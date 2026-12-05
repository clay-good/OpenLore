# Language support: the capability registry, the coverage matrix, and adding a language

OpenLore's reach is its languages. This page is the canonical reference for **what OpenLore
extracts per language**, how that is made observable, and the minimal checklist for adding or
widening a language.

## The capability set

Each language backs a fixed, closed set of capabilities. A capability is either backed by data
(supported) or absent (fail-soft) — there is no partial-credit fiction.

| Capability | Meaning | Authoritative source |
|---|---|---|
| `signatures` | A dedicated signature extractor (params/return shape) rather than the generic fallback. | `SIGNATURE_LANGUAGES` (`signature-extractor.ts`) |
| `callGraph` | Function/method node + call-edge extraction — the substrate every reachability conclusion rests on. | `CALLGRAPH_LANGUAGES` (`call-graph.ts`) |
| `complexity` | Grammar-shaped lexical estimation of per-function cyclomatic complexity for triage and ranking. Unsupported languages carry no complexity value. | `COMPLEXITY_LANGUAGES` (`call-graph-complexity.ts`) |
| `imports` | Import/package resolution into the `import`-confidence cross-file edge path. TS/JS follows re-export/barrel chains; Python resolves leading-dot modules; Go resolves imported packages and same-package siblings; Java/Kotlin/C#/PHP resolve statically bindable `import`/`using`/`use` bindings from package or namespace declarations. Ruby remains name-only because its load forms do not statically bind names. | `IMPORT_RESOLUTION_LANGUAGES` (`import-resolver-bridge.ts`) |
| `cfgOverlay` | A control-flow-graph overlay (branches/loops) via the data-driven CFG language table and grammar-shape adapters. | `cfgSupportsLanguage()` (`cfg.ts`) |
| `typeInference` | Lightweight receiver-type inference, used to resolve method calls to their class. | `TYPE_INFERENCE_LANGUAGES` (`type-inference-engine.ts`) |
| `receiverResolution` | Chained intra-object receiver resolution — `this.<field>.m()` / `self.<field>.m()` — through a per-file registry of declared field types (annotation, `new T()`, constructor parameter property, Python `__init__` annotation, class-body annotation, or `self.x = T()` construction — where a capitalized name the file declares as a `def` is a factory, not a class, and is refused) and locally-declared return types. A resolved call becomes a `receiver_inferred` edge; a receiver the registry cannot bind emits NO edge and is disclosed as a boundary by `analyze_error_propagation`, never guessed. Backed for TypeScript/JavaScript/Python. A language without it does not bind the shape; what it records instead is its own call query's business, and the three outcomes differ: Java/C# capture the chained receiver and fall through to ordinary member-call handling; **Go captures no chained receiver at all**, so it records nothing (a known open gap); and **Ruby is worse than either** — its call query matches only the receiverless alternative, so `self.repo.save` / `@repo.save` emit a raw edge carrying NO receiver, which then binds by `name_only` to any same-named method in the repository. All three are pre-existing and untouched here. | `RECEIVER_REGISTRY_LANGUAGES` (`receiver-registry.ts`) |
| `styleFingerprint` | Descriptive per-language idiom-frequency profile (function form, binding, conditional, async, string, naming case) with an evidence floor + enforcement-awareness. Backed for TypeScript/JavaScript/Python/Go. | `STYLE_FINGERPRINT_LANGUAGES` (`style-fingerprint.ts`) |
| `iacProjection` | Infrastructure-as-code projection (resources/edges) onto the unified graph. | `isIacLanguage()` / `IAC_LANGUAGES` (`iac/types.ts`) |
| `iacCodeBinding` | Infrastructure-to-code binding: a resource that names the code it runs (a Lambda handler, a Serverless `functions.*.handler`) is linked to the indexed function by a `deploys_symbol` edge, resolved literally — through the project's own `outDir`/`rootDir` or `main`/`source` mapping when the handler names built output. Backed for Terraform, CloudFormation/SAM and Serverless. An ecosystem WITHOUT it names no code, so no binding is looked for; an unresolvable handler is disclosed, never dropped. See [iac.md](iac.md). | `IAC_CODE_BINDING_LANGUAGES` (`iac/deploy-binding.ts`) |
| `contractSchemas` | Interface-schema reading and projection: each declared operation becomes a graph node bound to the route handler that serves it (`implements_endpoint`) and to the function enclosing the call that consumes it (`consumes_endpoint`), matched literally by method and normalized path. Backed for OpenAPI 3.x and Swagger 2.0 (tagged `OpenAPI`), protobuf v3 (`Protobuf`: RPCs bound through gRPC server registrations) and GraphQL SDL (`GraphQL`: root fields bound through literal resolver maps). A format WITHOUT it is not read, so it declares no operation — never "this repository declares none". See [contracts.md](contracts.md). | `isContractLanguage()` / `CONTRACT_LANGUAGES` (`contract/types.ts`) |
| `crossServiceHttp` | Cross-service API topology: outbound HTTP client call sites and/or server route registrations are matched into `http_endpoint` edges across the process (and, under federation, the repo) boundary. Clients: TS/JS (`fetch`/`axios`/`ky`/`got`), Python (`requests`/`httpx`), and Go (`net/http`); routes: TS/JS (Express/NestJS/Next), Python (FastAPI/Flask/Django), Java (Spring/JAX-RS). | `CROSS_SERVICE_HTTP_LANGUAGES` (`http-capability.ts`) |
| `dynamicBoundary` | Dispatch the resolver cannot follow — reflective invocation, computed-member dispatch, `eval`, dynamic import, metaprogrammed definition, DI-container resolution, and (TS/JS) a tagged message send with no indexed consumer — recorded as a disclosed **boundary site** — unless `literalReflection` binds it to an edge. Backed for TypeScript/JavaScript/Python/Ruby/Go/Java/PHP/C#. A language WITHOUT it records no site because none is looked for, never because it contains no dynamic dispatch. | `DYNAMIC_BOUNDARY_LANG_SPECS` (`dynamic-boundary.ts`) |
| `literalReflection` | The structurally provable part of reflective dispatch becomes an edge: a **literal dispatch table** — `HANDLERS[k]()` / `HANDLERS["create"]()` over a module-private `const` object whose name is used nowhere in the file except its declaration, a type query, and as the receiver of an immediately invoked subscript, in a file that evaluates no code. Each entry binds by its same-file module-level function declaration (or `const` arrow), never by name; an imported, reassigned, or `this`-using entry keeps the construct a site. A variable key binds every entry or none (none over the synthesis fan-out cap); a literal key binds its own entry. Edges carry `confidence: 'synthesized'` and `synthesizedBy: 'literal-reflective'`; bound constructs are persisted separately so a directly-resolved-only conclusion still discloses them; a subset rebuild, or a file with more recorded constructs than the per-file retention bound, binds nothing. Self-typed receivers (`this["m"]()`, `getattr(self, "m")()`, Ruby `send(:m)`), bare-name reflection, DI-container resolution, and Python dicts are never resolved. Backed for TypeScript/JavaScript. | `supportsLiteralReflection()` over `DYNAMIC_BOUNDARY_LANG_SPECS` (`dynamic-boundary.ts`) |
| `messageTopology` | A message hop becomes an edge. A **send** is an object literal handed to a transport call (`send`, `postMessage`, `sendMessage`, `dispatch`, `broadcast`, `publish`, `emit`, also through `JSON.stringify`) whose discriminant field (`type`, `kind`, `action`, `event`, `op`, `cmd`, `command`, `tag`) holds a static tag: a string, a substitution-free template, or `Const.MEMBER` with `Const` bound at module scope or imported (a parameter or local is not static). A **consumer** is a `switch (m.type)` case (empty cases fall through), `if (m.type === tag)` (also as one `&&` operand), an early-exit `if (m.type !== tag) return;`, or `m.type === tag ? … : …`. The edge runs from the sending function to the clause's enclosing function and, when the clause is one call, to that callee (never a method on another object or a package import). A handler in a test file pairs only with a send in the same file. Edges carry `confidence: 'synthesized'` and `synthesizedBy: 'message-topology'`, share the event-channel fan-out cap, and are never treated as calls: `verify_claim` calls them unverifiable, `analyze_error_propagation` does not follow them, test reach and `tested_by` ignore them, a change-impact path across one is marked `crossesMessageHop`, `find_path`, `trace_execution_path` and `orient` label the hop with `via` (as for every synthesized rule), and `blast_radius` counts them per symbol (`synthesizedEdges`). A send no recognized clause selects is a `message-send` dynamic-boundary site with the most specific reason (`over-cap`, `unattributed-caller`, `unattributed-message-consumer`, `uncomparable-message-consumer`, `test-only-message-consumer`, `unindexed-message-consumer`). Declared union types are not read. Backed for TypeScript/JavaScript. | `MESSAGE_TOPOLOGY_LANGUAGES` (`message-topology.ts`) |
| `errorPropagation` | Static exception escape/handler extraction for TypeScript, JavaScript, Python, Java, and C#; Java/C# typed handlers are exact-name lower bounds, with finally/resource-cleanup limits disclosed. Go uses a separate value-shaped model for proven returned-error positions and a narrow unconditional deferred-recover pattern; ambiguous result types, unwind ordering, and unresolved calls are boundaries, never exception terminology. | `ERROR_PROPAGATION_LANGUAGES` (`exception-flow.ts`) |
| `deprecationMarkers` | The language's standard deprecation marker is recorded on the symbol with its replacement hint: a JSDoc `@deprecated` tag at the start of a line of the block right before the declaration (past `export`/modifiers and a `const name =` binding) for TypeScript/JavaScript, a `Deprecated:` comment paragraph for Go (staticcheck SA1019's convention), and a `@deprecated` / `@warnings.deprecated` / `@typing_extensions.deprecated` decorator for Python (PEP 702). The word "deprecated" in prose is never read. `structural_diff` reports calls a diff adds into marked symbols as `deprecated-symbol-use`. Java/Kotlin annotations and Python's `.. deprecated::` directive are not read yet. | `DEPRECATION_MARKER_LANGUAGES` (`call-graph-extract.ts`) |
| `assertionRecognition` | A recognizer identifies the test framework's assertion calls and the values they assert on, so each test-to-symbol relationship is classed `asserts-on` (an assertion consumes the symbol's output), `exercises` (the test calls it, no recognized assertion uses the result) or `reaches` (only through other functions). TypeScript/JavaScript: Vitest/Jest `expect`, Node `assert`, Chai; Python: pytest `assert`, `pytest.raises`/`warns`, unittest `self.assert*`; Go: testify `assert`/`require`, and `t.Error*`/`t.Fatal*` under an `if`. The data flow stays inside one test body and follows one helper in the same file. A language without this classes every relationship `reaches` with the reason, and never calls a symbol untested. Feeds `verify_claim` kind `tested` and the `evidence` field of `select_tests`, `blast_radius` and `verify_change`. | `ASSERTION_RECOGNITION_LANGUAGES` (`test-evidence.ts`) |
| `ffiBridges` | A call across a language binding becomes an edge. Recognized bindings, a closed set: napi-rs `#[napi]` (bound name: `js_name`, else the ident in convert_case camelCase; a method only when it carries `#[napi]` itself; a struct's `js_name` renames its class), wasm-bindgen `#[wasm_bindgen]` (`js_name`, quoted or not, else the ident; every `pub` method of a bound impl, under `js_class`; `extern "C"` blocks are imports, not bindings), pyo3 `#[pyfunction]` (also through `cfg_attr` and inside a `#[pymodule]` body) and `#[pymethods]` (`name = "…"` among the attribute's own arguments, else the ident; `#[new]`, getters, setters and class attributes are not calls; `#[pyclass(name)]` renames the class), and cgo `//export Name` in a Go function's doc comment, naming that function. A call joins only when ALL hold: the resolver left it as an `external` leaf that is not a standard-library, HTTP, database or filesystem API; it comes from a calling language of the kind (napi, wasm-bindgen: TypeScript/JavaScript; pyo3: Python); its name is the bound name; and its file imports that name under its own name (for `x.f()` on a free function, the module `x`; for a method, its class) from the binding's crate, the directory above its `src/`: by a relative path to the crate directory or to a file the binding's tool generates directly there (napi-rs: `index`, a `*.node` addon; wasm-bindgen: wasm-pack's `pkg/`), or for pyo3 by a top-level import of exactly a module the crate declares with `#[pymodule]` (`import native`, `from native import f`). A package specifier (`@scope/native`) is never evidence, nor is a dotted Python module path (`a.b._rust`): either may name another package, so such a call stays unjoined. A method binding joins only a call that names its exported class. A TypeScript, JavaScript or Python call never resolves into another language's source by import, by inferred type, or by name, and a name it imports from another language's directory is never guessed onto a same-named function elsewhere: only this join crosses. A name the file imports from more than one place is no evidence. The edge is `synthesized` with `synthesizedBy: 'ffi-<kind>'`; the external edge stays beside it. Two bindings with one bound name in the imported crate join nothing and are an `ffi` ambiguous site. cgo exports are not joined: a C call to one already resolves by its name. A foreign name computed at run time, `dlsym`/`GetProcAddress` with a non-literal name (C/C++) or `getattr(lib, name)` on a `ctypes` library (Python, also `self.lib`), joins nothing: the sites are recorded in `.openlore/analysis/ffi-bindings.json` (written by every analyze, empty when there is no binding) and disclosed as an `ffi-boundary` crossing by `verify_claim` (`dead`, `safe-to-change`), `find_dead_code`, `analyze_impact` and `blast_radius` for the symbols such a name can find: a Rust function with `#[no_mangle]`/`#[export_name]`, or a C/C++ function that is not `static`. A declared binding is never confirmed dead or safe to change: it may be called from outside the repository. A `#[pymodule]` init function counts as one (Python's import machinery calls it) but joins nothing. A call that resolves through the caller's own import to the crate's generated `.d.ts` declaration (napi-rs `index.d.ts`, wasm-pack `pkg/*.d.ts`) joins to the binding too. In a repository-scoped matrix the cell is on only when a language on the other side of a bridge is present. Not claimed: JNI, N-API C registration (`napi_create_function`), `ctypes` prototypes, a call through a package name, an aliased import (`import { f as g }`, `from m import f as g`) or a re-export barrel, a dynamic `import()`, a call inside an anonymous function (no caller node), and a caller in a package outside the repository. | `FFI_BRIDGE_LANGUAGES` (`ffi-bindings.ts`) |
| `moduleCallers` | A call outside every named function — a top-level call, a call in a module-level array or object, a call in an anonymous callback at module level — is an edge from the file's **module caller**, named "module code in <file>", at the real call line. The module caller has no span and is not a code unit: it is never a hub, god function, entry point, dead-code candidate, coverage gap, clone, leaf, low-risk candidate, search result or public symbol. Module code is live when its file is loaded: a test file, a file a configuration invokes, a file with a live function, or a file a live file imports. A function that only unloaded module code calls is `unverifiable` for `verify_claim` `dead` and `low` in `find_dead_code`. Backed for TypeScript/JavaScript/Python (Python private and dunder functions are nodes too). A language WITHOUT it records no such call, so a quiet caller list there does not mean nothing calls the function. | `MODULE_CALLER_LANGUAGES` (`call-graph-types.ts`) |

## The registry is derived, not hand-listed

The declarative registry (`src/core/analyzer/language-support.ts`) is the single source of truth for
"what we know about language L" — but it is **computed** from the same structures the extractors
consult at run time (the table above), never hand-maintained in parallel. So the coverage matrix
cannot silently drift from what the analyzer actually does. `language-support.test.ts` behaviorally
cross-checks **every member** of the `signatures`, `callGraph`, `complexity`, `imports`, `typeInference`,
`receiverResolution`, `cfgOverlay`, `styleFingerprint`, `crossServiceHttp`, `errorPropagation`, and
`dynamicBoundary` sets by running the real extractor on a per-language fixture and asserting it produces
output (a malformed entry that produced nothing fails the test, not just the predicate tautology);
`iacCodeBinding` is cross-checked both ways too: exactly against `IAC_CODE_BINDING_LANGUAGES`, and
behaviorally by requiring each member to emit a resource that carries a `deploys` handler.
`cfgOverlay` and `iacProjection` are additionally asserted exactly against their predicates
(`cfgSupportsLanguage`, `isIacLanguage`) for every language, and `iacProjection`'s per-ecosystem node
tagging is covered by the dedicated `iac/*.test.ts` suite and an end-to-end analyze check.
`literalReflection` is cross-checked in `literal-reflection.test.ts` instead: the claimed set must equal
the languages with a declared table rule, and each member must produce an edge on its fixture.
`messageTopology` is cross-checked in `message-topology.test.ts`: TypeScript and JavaScript must each
produce a message edge on a fixture, and no other language may claim it. `deprecationMarkers` is
cross-checked in `deprecation-markers.test.ts`: the claimed set must equal `DEPRECATION_MARKER_LANGUAGES`,
and the live extractor must record a marker for each member on a fixture. `assertionRecognition` is
cross-checked in `language-capability-conformance.test.ts`: the fixture set must equal
`ASSERTION_RECOGNITION_LANGUAGES`, each member must class an asserted call `asserts-on`, and a non-member
is reported unsupported, never classed. `moduleCallers` is cross-checked in `language-support.test.ts`: each member must give a top-level call
an edge from its module caller on a fixture, and a non-member must give none.

This means an over-claimed matrix is structurally prevented — which matters, because an over-claimed
coverage matrix is worse than none.

> **JavaScript note.** JavaScript is parsed by the TypeScript extractor, so a JS-only repo may report
> its detected language as `TypeScript` in some repo-level views even though JS is a first-class
> registry key (named-mode `get_language_support` for `JavaScript` reports its real capabilities, and
> the style fingerprint slices JS and TS apart by the file's actual language).

## Supported languages

OpenLore extracts a static call graph using the same `FunctionNode`, `CallEdge`, and `ClassNode`
primitives for every language below. A call becomes an edge only when its target resolves to a
function declared in the project. Dynamic dispatch, reflection, `eval`, and computed or variable
call targets emit no edge rather than a guessed one.

| Language | Extensions | Grouping | Notes |
|---|---|---|---|
| TypeScript | `.ts` `.tsx` `.mts` `.cts` | classes | TSX uses the TSX grammar. |
| JavaScript | `.js` `.jsx` `.mjs` `.cjs` | classes | Parsed by the TypeScript extractor. |
| Python | `.py` | classes | — |
| Go | `.go` | structs (file-module) | — |
| Rust | `.rs` | impl/traits | — |
| Ruby | `.rb` | classes/modules | — |
| Java | `.java` | classes/interfaces | — |
| C++ | `.cpp` `.cc` `.cxx` `.hpp` `.h` | classes/namespaces | `.h` defaults to C++; see below. |
| Swift | `.swift` | classes/structs | — |
| C# | `.cs` | namespace/class/struct/record/interface | Methods, constructors, and local functions. |
| Kotlin | `.kt` `.kts` | class/object/interface/companion | Extension functions record the receiver type in `className`. |
| PHP | `.php` `.phtml` | class/trait/interface/enum | Instance, static, and free-function calls. |
| C | `.c` `.h` | file scope | Functions and calls; no classes. |
| Scala | `.scala` `.sc` | object/class/trait | Methods plus instance and object calls. |
| Dart | `.dart` | class/mixin/extension/enum | Functions, methods, and constructors. |
| Lua | `.lua` | file scope | Named, local, dotted, and method functions. |
| Elixir | `.ex` `.exs` | `defmodule` | Multi-clause definitions collapse to one node with a clause count. |
| Bash | `.sh` `.bash` | file scope | Edges target project-defined functions, not external binaries. |

### Script containers

Vue (`.vue`), Svelte (`.svelte`), and Astro (`.astro`) are recognized script containers. Their support
records distinguish direct container semantics from the capabilities backed inside extracted scripts.
OpenLore extracts plain `<script>` blocks through the JavaScript lane and `<script lang="ts">` blocks
through the TypeScript lane. The surrounding file is blanked without changing offsets or newlines, so
functions, calls, signatures, CFG, and style facts retain their true container-file positions.
`get_language_support` accepts the format name or extension (for example, `.svelte`) and reports those
script-scoped capabilities alongside the remaining container limitations.

Template expressions, framework macros, and Svelte reactive statements remain unanalyzed. Analyze,
orient, and doctor disclose that boundary and report the number of container files and script blocks;
they never treat a function reached only through framework magic as proven dead.
Container files over 1,000,000 characters are excluded before parser-lane allocation and reported as
`size-cap` parse-health exclusions.

### The `.h` rule

Both C and C++ claim `.h` headers. A header in a project containing any C++ source (`.cpp`, `.cc`,
`.cxx`, or `.hpp`) is C++; a header in a project with C sources and no C++ source is C; and a
standalone or ambiguous header defaults to C++. The C++ grammar is a superset, so this bias avoids
losing templates and namespaces.

### Graceful grammar degradation

If a native grammar is unavailable or ABI-incompatible, OpenLore warns once, keeps the file in
keyword search, and skips graph extraction for that language without aborting analysis. Dart is the
only language served by a portable WASM grammar rather than the native lane, in an isolated WASM
module; if that backend is unavailable, it degrades in the same way.

Dart stays on WASM as a deliberate hold rather than for lack of an alternative. A native Dart
grammar does exist and parses byte-identically (issue #472), but the only fitting package is a
single-maintainer fork with negligible download volume, so the swap was declined on supply-chain
grounds — the WASM binaries in use come from a build with SLSA provenance instead. Revisit if a
well-supported native build appears.

Lua used to share that lane and no longer does: it moved to the maintained
`@tree-sitter-grammars/tree-sitter-lua` grammar on the native lane, which ships prebuilt bindings
for every supported platform. That migration is what lifted the `web-tree-sitter` pin — the old
`tree-sitter-wasms` binaries were rejected by every loader from 0.26 onward, with an empty-message
throw that silently removed both languages from the call graph — and it hands Lua two capabilities
the WASM lane cannot offer: trustworthy parse-health and an enforceable in-parse deadline (the rest
of the per-file extraction budget is language-independent and applies to the WASM lane too). Dart's
binaries moved to the `@repomix/tree-sitter-wasms` rebuild, whose parse trees are byte-identical to
the old ones. Both halves of the remaining lane are pinned exactly, and a guard test fails if
either is loosened to a range, so loader and binaries can never drift apart unreviewed.

### Out of scope

SQL, R, MATLAB, HTML/CSS markup, and Markdown/JSON/YAML configuration are not call-graph-shaped (except
where a format is explicitly supported as Infrastructure-as-Code). Deferred general-purpose
languages include Objective-C, Perl, Haskell, Clojure, F#, Groovy, OCaml, Zig, Nim, Julia, Erlang,
VB.NET, PowerShell, Fortran, and COBOL.

## The fail-soft contract (uniform)

A language with **no registry record**, or a record that does **not back a capability**, yields
*nothing* for that capability — never an error, never a guess. Asking about an unsupported language is
honest: `languageSupport('Haskell')` returns `{ known: false, capabilities: [] }`; it does not throw
and does not fabricate. This is the same fail-soft behavior the CFG builder already practiced, now a
guaranteed contract for every capability.

The payoff is **interpretability**: a quiet structural result becomes readable. "No callers for `foo`
in a Kotlin file" means "no callers" only if `callGraph` is supported for Kotlin; if it is not, the
quiet means "calls are not extracted for this language," not "nothing reaches it."

## Observing coverage

Two surfaces expose the matrix:

- **The analysis digest.** `openlore analyze` writes a **Language coverage** section into
  `.openlore/analysis/CODEBASE.md` (`✓` backed, `·` fail-soft), scoped to the repo's detected
  languages.
- **The `get_language_support` MCP tool** (opt-in, `--preset full`). With no argument it returns the
  matrix for the repo's detected languages (an empty list when none are detected — never the whole
  registry); with a `language` it returns that one language's support as a pure registry lookup (no
  analysis required, fail-soft for unknown languages). The `language` argument is resolved
  **case-insensitively** and trimmed, so `"go"`, `"GO"`, and `" Go "` all resolve to `Go`. Classified
  as a `conclusion` tool; not in the lean/minimal first-run surface.

## Checklist: adding or widening a language

The registry record + its fixtures are the canonical, minimal path. To add a language `L`, or to widen
an existing one to a new capability:

1. **Wire the generic extractor for the capability** where one is data-driven:
   - `callGraph`: add an entry to `QUERY_LANG_SPECS` (`call-graph.ts`) with the grammar's node-type
     names, or a dedicated extractor for a native grammar; add `L` to `CALLGRAPH_LANGUAGES`.
   - `complexity`: add a grammar-shaped decision pattern to `CC_PATTERNS`
     (`call-graph-complexity.ts`) and a shape fixture to `call-graph-complexity.test.ts`.
   - `cfgOverlay`: add a `CfgLangSpec` to `SPEC_BY_LANGUAGE` (`cfg.ts`), including a small
     grammar-shape adapter when the language uses positional control-flow nodes; the registry reads
     `cfgSupportsLanguage` directly.
   - `signatures`: add a case to `extractSignatures` (or an `EXTRA_LANG_PATTERNS` row) and add `L` to
     `SIGNATURE_LANGUAGES`.
   - `typeInference`: add a case to `inferTypesFromSource` and add `L` to `TYPE_INFERENCE_LANGUAGES`.
   - `receiverResolution` (FIVE steps — the first two are easy to miss, and missing either fails
     silently rather than loudly):
     1. capture the chained receiver in `L`'s call query, setting `RawEdge.receiverField`;
     2. add an `L` branch to `collectReceiverFieldFacts` (`receiver-registry.ts`). Its dispatch is
        currently two-way (`Python` vs everything else), so a new language would otherwise fall
        into the **TypeScript** collector and be silently mis-parsed;
     3. add an `L` branch to `enclosingClassName` in the same file — its receiver-rebinding rules
        are TS-shaped and Python-shaped only, and a wrong owner is a FALSE EDGE, not a miss;
     4. teach `isSelfRootedMember` (`exception-flow.ts`) `L`'s member/wrapper node types, or the
        residue goes back to being silent while the matrix claims support;
     5. add `L` to `RECEIVER_REGISTRY_LANGUAGES` and drop a fixture into the `receiverResolution`
        behavioral test — and assert the BOUNDARY fires for an untypeable receiver, not only that
        a resolved edge appears.
   - `imports`: extend the live `buildBaseImportMap` path and add `L` to `IMPORT_RESOLUTION_LANGUAGES`.
   - `iacProjection`: add the ecosystem to `IAC_LANGUAGES` and its projector under `analyzer/iac/`,
     then add a case to `iac-projection-conformance.test.ts` and a fixture contributor to the
     `iacProjection is behaviorally faithful` block in `language-support.test.ts` — both guards fail
     until you do.
   - `iacCodeBinding`: populate `IacResource.deploys` in that ecosystem's extractor and add it to
     `IAC_CODE_BINDING_LANGUAGES` (`iac/deploy-binding.ts`), then wire a fixture into the
     `every iacCodeBinding ecosystem emits a resource carrying a deploys binding` test — it fails
     until a real extractor produces one, so the set cannot claim an ecosystem nothing binds.
   - `contractSchemas`: add the format to `CONTRACT_LANGUAGES` and its reader under `analyzer/contract/`,
     then wire it into `projectContracts` and the `contractSchemas` fixture map in
     `language-support.test.ts` — the real builder must emit a node tagged with it.
   - `crossServiceHttp`: add a client idiom to `extractHttpCalls` and/or a route framework to the
     route extractors (`extractRouteDefinitions`/`extractTsRouteDefinitions`/`extractJavaRouteDefinitions`),
     then add `L` to `HTTP_CLIENT_LANGUAGES` and/or `HTTP_ROUTE_LANGUAGES` (`http-capability.ts`);
     the union `CROSS_SERVICE_HTTP_LANGUAGES` drives the registry column.
   - `errorPropagation`: add an `L` branch to `specFor`/`getExceptionParser` in `exception-flow.ts`
     (the per-language throw/try/catch node-type spec + a tree-sitter parser) and add `L` to
     `ERROR_PROPAGATION_LANGUAGES`; drop an `ERRP_FIXTURES` entry in `language-support.test.ts`. Mind
     the language's catch semantics — typed catches need exact-name matching, untyped are catch-all.
2. **Make `detectLanguage` map the file** (extension or classification) to the canonical name `L`.
3. **Add `L` to the registry universe** if it is a brand-new name: `CODE_LANGUAGES` (extension-detected)
   — IaC ecosystem tags are derived automatically from `IAC_LANGUAGES`, and contract format tags
   from `CONTRACT_LANGUAGES`.
4. **Drop in a fixture** so the faithfulness test in `language-support.test.ts` exercises the new
   capability (the test asserts the claimed capability actually produces output — every member of
   every capability set is run through the live extractor). For a new `iacProjection` ecosystem, add
   it to the `contributors` map in that file's `iacProjection is behaviorally faithful` block so the
   real analyze pipeline must emit a node tagged with it — otherwise the guard fails, by design.
5. Run `npm run test:run`. The registry, the coverage matrix, and the `get_language_support` tool pick
   `L` up with **no new orchestration code** for the capabilities the generic extractors already
   implement.

The bar: the same languages extract the same nodes and edges as before, but "what we know about
language L" now lives in one declarative place, fail-soft is uniform, and coverage is queryable.
