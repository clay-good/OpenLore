# Reachability & Dead-Code Analysis

> Spec 20. Cross-language. Deterministic, offline, no API key.
> **Candidates, never deletion authority.**

`find_dead_code` answers three graph-reachability questions grep can't (it sees text, not reach)
and the model burns tokens guessing at:

- **"What code is unreachable / dead?"** — mark-and-sweep from roots; the unreached remainder.
- **"Is anything calling X?"** — reachability from every entry point.
- **"What becomes dead if I delete X?"** — the set reachable *only* through X.

Prior art is knip / ts-prune (mark-and-sweep from entry points) — but **TypeScript/JavaScript-only**.
This is the cross-language version over the unified tree-sitter graph (15+ languages).

## Read this first — honest limits

Static reachability **cannot see** dynamic entry points, framework magic (routes, DI, plugin
registries), reflection, or public API consumed *outside* the repo. All of these produce false
"dead" positives. So `find_dead_code`:

- treats **tests, imported symbols, route handlers (including every framework route in the route
  inventory), `main`, and files a config invokes** as roots,
- returns **confidence-tagged candidates with a reason**, never a verdict,
- and **never auto-deletes**.

Every response carries `soundness.posture: "candidates-not-authority"` and explicit caveats. Treat
it as a lead generator for a human/agent to verify — not a delete list.

### The blind spot is now named per answer, not per README

The paragraph above is a *standing* caveat: it cannot say which answer is affected. The analyzer now
records each construct the resolver cannot follow — a **dynamic-boundary site** — during the same
parse that builds the graph, so a conclusion can name the specific line that bounds it:

- a candidate with a site that can **name** it is capped at `low`, and the stated reason is
  `a computed member dispatch at src/cli/commands/doctor.ts:742 can reach this symbol without a
  graph edge` rather than only "dynamic language";
- the answer's `confidenceBoundary.knownUnknowable` carries a `dynamic-boundary` crossing listing
  the file, line and kind of every site inside the subgraph the answer traversed — bounded,
  deduplicated by kind and file, with the omitted count stated;
- `report_coverage_gaps` **withholds** its `also-dead` label for such a symbol (that label asserts
  the absence of any caller), and `verify_claim` resolves a `dead` or `safe-to-change` claim to
  `unverifiable` instead of `confirmed`.

Scope is computable, not repository-wide: a site qualifies a candidate only in the candidate's own
file or in a file whose transitive import closure can name it, in the candidate's own language, and
only for the kinds that can hide a *caller* (`reflective-invoke`, `computed-member`,
`container-resolution`). Sites outside that closure are left to the standing caveat above.

It is **disclosure only** — never resolution, and never the opposite conclusion. A boundary can
withhold a negative claim; it can never report a symbol as live, tested, or unsafe.

The statically provable subset is recovered as edges instead (`literalReflection` in
`docs/language-support.md`): a stable module-private dispatch table binds each entry by its same-file declaration, as
`synthesized` edges labeled `literal-reflective`. A construct that binds stops being a site; one that
does not stays a site with its refusal reason (`over-cap`, `unresolved-in-file-scope`, …), so recovery
shrinks the disclosed boundary without removing the disclosure. A `directResolvedOnly` answer ignores
those edges, so it folds the bound constructs back in as `synthesized-binding` sites and is
never less cautious than it was before the edges existed. A language
with no matcher records no site and is reported as *unsupported* by the capability registry, never as
containing no dynamic dispatch.

## How roots and confidence work

A node is a **root** (assumed live) if it is a test, is imported by name from another file, serves a
declared interface element (an HTTP route, a gRPC RPC, or a GraphQL field), is deployed by an
infrastructure resource, is `main`-like, or lives in a file a config invokes. Reachability is a
forward BFS from those roots.

A node is a **root** (assumed live) if it is a test, is imported by name from another file, is a
detected HTTP route handler, is a handler the **route inventory** pins to it, is `main`-like, or
lives in a file a config invokes. Reachability is a forward BFS from those roots.
### Route-inventory roots
Edge-derived roots alone are not enough. `http_endpoint`, `deploys_symbol`, `implements_endpoint`
and synthesized `route-handler` edges all need something to bind to — a cross-language call site, a
deploy resource, a declared OpenAPI operation, a statically-paired registration. A
framework-decorator route with no declared contract (`contractSource: "none"`) produces **none** of
them, so a `@Get('broadcast')` method that only Nest invokes used to read as high-confidence dead
while `get_route_inventory` listed it as a route — two contradictory answers from one build.
`route-inventory.json` is already written by `analyze`, so this is a **join, not new analysis**
(change: `root-framework-routes`). Each inventoried route is resolved to a graph node by **file +
handler name**, and a handler is rooted **only when it pins to exactly one declaration in that
file**:
| Outcome | What happens |
|---|---|
| exactly one declaration | liveness root, counted in `rootKinds.httpHandlers`, receipt in `routeInventoryRoots` |
| several declarations (`ambiguous`) | **not rooted**; every candidate of that name is capped `low` and told the inventory names it |
| none in that file (`handler-not-in-file`) | not rooted, counted |
| file not in the index (`file-not-indexed`) | not rooted, counted |
| no handler name, or one over 256 chars (`handler-not-named`) | not rooted, counted |
| an absolute path or one escaping the root (`outside-repository`) | not rooted, counted |
| past 50,000 routes (`over-cap`) | not rooted, counted |
Nothing is guessed — there is deliberately no basename or path-suffix fallback. **A root attributed
to the wrong node is worse than a disclosed unresolved handler, because it makes real dead code look
live.** Every refusal is counted by reason in `routeRootsNotAssessed` (with up to 10 routes listed)
and summarised as a caveat, exactly the way `contractRootsNotAssessed` discloses an unresolved
contract binding.
The join is O(routes + nodes): the file → name → ids index is built once and each route is a
constant-time lookup. The artifact is read through the bounded untrusted-artifact reader; an absent,
oversized, truncated, or non-JSON inventory degrades to the edge-only roots **with** a
`routeInventoryRoots.boundary`, never a crash and never a silent "no routes". Because an inventoried
route is a decorator literally above the declaration rather than a synthesized edge, these roots
apply in `directResolvedOnly` mode too.
Every framework the inventory names is an HTTP routing framework (nestjs, express, fastify,
nextjs-app, fastapi, flask, django, starlette, spring, jaxrs, …), so all of these roots count under
`rootKinds.httpHandlers`; `routeInventoryRoots.byFramework` breaks them down. No finer root label is
clearly true from that field alone.
### Declarations and generated files are not code that can be dead
Two whole categories used to be rated `high` where the verdict is a category error, not a false
negative:
- **TypeScript ambient declarations.** Every function-shaped symbol in a `.d.ts` / `.d.mts` /
  `.d.cts` is bodyless (`public static create(properties?: ITrace): Trace;`). There is no code there
  to be dead, so such a symbol is **not a candidate at any confidence** — excluded from the dead set
  that `find_dead_code`, `report_coverage_gaps`, `get_landmarks` and `verify_claim` all share, and
  counted in `declarationsExcluded`. For the exported contract's *shape*, use
  `certify_public_surface`.
- **Generated files.** A `*.pb.go` file's `Descriptor` / `ProtoMessage` / `ProtoReflect` /
  `GetXxx`, and an `UnimplementedFooServer.mustEmbedUnimplementedFooServer` that exists *only* to be
  embedded, are driven by protobuf reflection and Go embedding — never by a direct in-repo call. Each
  candidate's file is classified through the [generated-file guard](../src/core/services/generated-file-guard.ts)
  and a candidate in a generated, vendored, or lockfile file is **capped at `low`** with the guard's
  rule, match and certainty named in the reason. They stay candidates (nothing here proves a caller);
  they are just never *asserted*.

### Config-wired roots

Code that only configuration invokes has no importer, so without evidence it reads as orphaned
(change: `add-framework-entry-point-adapters`). Deterministic adapters read:

| Config | What counts as wiring |
|---|---|
| root `package.json` | `bin`, `main`, `module`, `exports` targets; files run by `scripts`; `jest` setup files |
| declared workspace manifests | the same keys, in the `package.json` of every member the root `workspaces` field (array or `{ packages: [...] }`) or `pnpm-workspace.yaml` `packages:` declares; each reference resolves against that manifest's own directory and is receipted with its own path |
| `tsconfig.json` | `files`; `outDir` → `rootDir` maps a build output (`dist/cli/index.js`) back to its source |
| `vitest`/`vite`/`jest` config | literal `setupFiles` / `globalSetup` values |
| `.github/workflows/*.yml` | files run by `run:` steps, relative to the step's `working-directory` |

A command wires a file only when it **executes** it: the script after a runner (`node`, `tsx`,
`python`, `bash`, …, past wrappers such as `cross-env` or `npx`), a `--require` / `--import` preload,
or a path in command position. A path passed as an argument (`eslint src/x.ts`), a redirect target
(`> dist/out.js`), or heredoc content is not wiring.

Every function in a wired file becomes an `externally-wired` root: the graph has no node for
module-scope code, so a wired file's load-time calls cannot be told from its helpers, and the bias
stays false-live over false-dead. The report counts them in `rootKinds.externallyWired` and lists each
wired file with its receipts (config file and key) in `externalWiring.files`.

A reference the adapters cannot resolve is listed in `externalWiring.boundaries` with a reason and
counted in a caveat, never guessed: `dynamic-reference` (a variable, `${{ }}` expression, or glob),
`unsupported-form` (a module run by name, a path after a `cd`, or a config with too many references),
`target-not-found`, `build-output-unmapped` (a build output tsconfig does not map to a source),
`outside-repository`, `unreadable-config` (a link, a non-regular file, or one over 1 MB), and
`unparsed-config`. Only the DECLARED workspace set is read — the tree is never searched for
manifests — so a `package.json` outside it contributes nothing; a repository that declares workspaces
carries that limit as a standing `externalWiring.boundaries` entry, together with any pattern that
leaves the repository (`outside-repository`), a brace list / character class / extglob pattern, and an
exact count of members left unread past the cap of 256. A member manifest's own `workspaces` field is
not followed. Framework routing conventions and other config formats are not read, and only POSIX
shell workflow steps are tokenized (a PowerShell or cmd step is an `unsupported-form` boundary). On this
repository, 36 of 1,018 entry points are in config-wired files.

### A root is labelled by the protocol it serves

A function that serves a *declared* interface element is a root: whoever calls that element invokes
it, in this repository or outside it. That binding is one edge kind (`implements_endpoint`) with
three producers, so the count names the protocol rather than assuming HTTP:

| Count | Where the root comes from |
|-------|---------------------------|
| `rootKinds.grpcHandlers` | a gRPC RPC — a method a protobuf `service` RPC is bound to through a server registration |
| `rootKinds.graphqlResolvers` | a GraphQL field — a resolver a literal resolver map names for a schema field |
| `rootKinds.httpHandlers` | an HTTP route — an OpenAPI/Swagger operation a route registration serves, a cross-language `http_endpoint` edge, or a synthesized framework route handler (the last only outside strict `directResolvedOnly` mode) |

A gRPC or GraphQL binding is identified POSITIVELY, by the bound contract node's own format tag
(`Protobuf` / `GraphQL`) — never inferred from the absence of the other protocols. The three are made disjoint by
precedence (gRPC → GraphQL → HTTP), as `deployed` already takes precedence over all of them: a
function that serves both a proto RPC and a GraphQL field is counted once, under `grpcHandlers`.
`httpHandlers` is the fallback lane as well as the HTTP lane — a binding whose contract node carries
no readable format tag is counted there, so read it as "an HTTP route, or a contract binding whose
format could not be read".

`rootKinds` is not a partition, and this split does not make it one — `externallyWired` carries no
exclusions at all, so a jest setup file's functions are counted under both `tests` and
`externallyWired`, and an imported route handler under both `imported` and `httpHandlers`. The split
only stops a non-HTTP binding being labelled HTTP.

Confidence is deliberately conservative — the bias is toward **false-live over false-dead**:

| Confidence | When |
|------------|------|
| `high` | static language whose imports the dependency graph extracts (TypeScript/JavaScript/Java/Kotlin) · no internal caller · not imported by name · **and its module is not imported anywhere** |
| `medium` | reachable only from other dead code, or no dependency-graph signal available, **or a language whose imports are not extracted** (Go, Rust, C#, …: "not imported by name" is not evidence there) |
| `low` | dynamic language (Python/Ruby/PHP/…), **or its module is imported elsewhere** (namespace/default/re-export usage the named-import scan can't resolve), **or a dynamic-boundary site can name it**, **or contract wiring names it and the binding was refused**, **or the route inventory names it as a handler it could not pin**, **or its file is classified generated/vendored**, **or its nearest `package.json` was not read for wiring** (neither the root's nor a declared workspace member's) |
| *(not a candidate)* | a bodyless declaration in a `.d.ts` / `.d.mts` / `.d.cts` file — counted in `declarationsExcluded` |

That last rule matters: on a real repo it cut high-confidence candidates from ~470 to ~35 — a
symbol living in a module something else imports is never flagged `high`, because the specific
usage may be a namespace or default import this static scan doesn't resolve.

### Contract wiring the projection refused to bind

A handler bound to a declared operation is a liveness root. A binding the contract projection
**refused** roots nothing — so a gRPC `RegisterOrderServiceServer` call or a GraphQL resolver map can
name a function literally while that function reaches no root and looks dead. Each refusal is
disclosed as precisely as it can be, and a candidate it names is capped at `low` with the reason;
`contractRootsNotAssessed` names the registration site.

| The refusal names | Capped |
|---|---|
| a function (a grpc-js map entry, a resolver entry) | every candidate of that name |
| an implementation class (a Go/Python servicer type) | the candidates of that class — in one directory where the projection's scope rule proves it (Go, unqualified type), by name alone otherwise |
| no function at all — `server.addService(Echo.service, serviceImplementation)` hands over a variable | every candidate in the file that declares the registration |

File scope is the honest granularity for the third row: the registration does not contain the
handler names at all, and such an object is written where it is registered. A refusal that names no
function and whose implementation *was* readable — an inline handler, or an unknown field or service
with an all-inline map — caps **nothing**: it left no named symbol unrooted, so capping would print
a reason that is false about the repository.

**The cap reads the complete refusal list, not the 20-item reader slice.** `cg.contracts` carries
`unboundHandlerNames` — deduplicated symbol, class and file names over every refusal — because a
display cap must not decide a correctness question (grpc-go discloses 43 refusals, so an items-only
rule would give up that repository's entire `high` tier). An index written before that field
existed, or one past the field's own 2,000-name cap, cannot name every refusal; then and only then
the whole repository gives up `high`, stated once in `contractRootsNotAssessed.refusalsNotNamed` and
in `soundness.caveats`, not only on a row that happened to reach the `high` branch.

### What this cap does NOT cover

It is a lower bound, and `soundness.caveats` says so in the response:

- an implementation object assembled in **another module** than the registration;
- a registration style the scan does not read at all — its RPC is listed in `unboundRpcs`, and its
  handler can still be rated `high`;
- a GraphQL resolver-plumbing key (`__resolveType`), which produces no refusal row;
- OpenAPI `unresolvedBindings`, which name no symbol (a route's `handlerName` falls back to the
  placeholders `handler` / `unknown` when extraction fails, so it cannot ground a match).

Where the refusal names only a file, unrelated candidates in that file are capped too — precision
lost, never soundness.

### Cross-language bindings (napi-rs, pyo3, wasm-bindgen, cgo)

A Rust or Go function exported through a declared binding is called from another language. When
the caller is in this repository and imports the name from the binding's crate, the call is an
`ffi-<kind>` synthesized edge (see [language support](language-support.md), capability
`ffiBridges`), so the function is reachable and is not listed. When no caller is in the repository,
the function is still listed, but never as `high`: its reason says it is declared as a
cross-language binding and may be called from outside the repository, and `verify_claim` returns
`unverifiable` for `dead` and `safe-to-change`. A foreign name computed at run time (`dlsym` or
`GetProcAddress` with a non-literal name, `getattr` on a `ctypes` library) gets no edge; while one
exists, every function it can find (a Rust `#[no_mangle]`/`#[export_name]` function, a C or C++
function that is not `static`) is capped `low` with the sites named, and the two claims are
`unverifiable`.

What is not claimed: JNI, N-API C registration, `ctypes` prototypes, a call into a binding from a
package outside the repository (the bound function is capped instead), and a method binding called
on an instance (`x.inc()`): only a call that names the class joins.

### Re-export / barrel resolution raises recall (fewer false-dead)

A reachability conclusion is only as sound as the call graph is complete. The TS/JS import resolver
follows re-export chains — `export { x } from './impl'`, `export * from './x'` (and TypeScript's ESM
`.js` specifiers) — through any depth of barrel to a symbol's **true definition**, and that resolution
runs on every cross-file *call edge* (not just base classes). A call imported through a barrel resolves
to the real target (labelled `re_export`) instead of stalling at the barrel and falling through to the
ambiguous first-same-named-candidate (`name_only`). Concretely, dogfooding this repo moved **29 symbols
off the false-dead / false-entry-point list** — e.g. `EdgeStore.open` went from a reported *zero
callers* to its real 22 — because a method/static call through an imported receiver now binds to its
definition. See [openspec/changes/archive/add-call-resolution-recall/](../openspec/changes/archive/add-call-resolution-recall/).

## Tool contract

```jsonc
// Candidate dead-code report
{ "directory": "/abs/path", "maxResults": 100, "filePattern": "src/" }

// "What becomes dead if I delete X?"
{ "directory": "/abs/path", "ifDeleted": "parseConfig" }
```

Report output:

```jsonc
{
  "stats": { "analyzed": 1455, "roots": 399, "reachable": 790, "candidateDead": 665 },
  "rootKinds": { "tests": 0, "imported": 393, "grpcHandlers": 0, "graphqlResolvers": 0, "httpHandlers": 0, "externallyWired": 4, "deployed": 0 },

  "rootKinds": { "tests": 0, "imported": 393, "httpHandlers": 0, "externallyWired": 4 },
  "routeInventoryRoots": { "routesRead": 494, "rooted": 486, "byFramework": { "nestjs": 483, "express": 2, "fastify": 1 } },
  "routeRootsNotAssessed": {
    "total": 8, "byReason": { "ambiguous": 5, "handler-not-in-file": 3 },
    "items": [{ "method": "GET", "path": "/x", "framework": "nestjs", "file": "src/a.controller.ts", "handler": "get", "reason": "ambiguous" }],
    "note": "An inventoried route whose handler pins to exactly one declaration is a liveness root. …"
  },
  "declarationsExcluded": { "count": 912, "files": ["packages/proto/generated/cjs/protobuf.d.ts"], "note": "…" },
  "externalWiring": {
    "files": [{ "file": "src/cli/index.ts", "receipts": [{ "config": "package.json", "key": "bin.openlore" }], "roots": 4 }],
    "boundaries": [{ "config": "package.json", "key": "scripts.run", "reference": "$SCRIPT", "reason": "dynamic-reference" }]
  },
  "byConfidence": { "high": 35, "medium": 35, "low": 595 },
  "candidateDead": [
    { "name": "isValidEmail", "file": "src/utils/validation.ts", "language": "TypeScript",
      "fanIn": 0, "confidence": "high",
      "reason": "no internal caller; not imported by name from any other file; not a test, route handler, or main entry" }
  ],
  "coverage": { "languages": ["TypeScript", "Python", "Go"], "exportSignal": "dependency-graph" },
  "soundness": { "posture": "candidates-not-authority", "caveats": ["These are CANDIDATES…", "…"] }
}
```

Delete-impact output:

```jsonc
{
  "target": "handler",
  "becomesDeadIfDeleted": [{ "name": "helper", "file": "src/app.ts", "language": "TypeScript", "fanIn": 1 }],
  "count": 1,
  "note": "These nodes are reachable only through the target. Deleting it orphans them — verify before removing."
}
```

## How it works

Pure read over the existing graph — **no schema change**:

- **Reachability** — forward BFS over [`buildAdjacency`](../src/core/services/mcp-handlers/graph.ts)'s
  forward map from the root set; candidate-dead = code nodes not reached. External and
  infrastructure (IaC) nodes are excluded.
- **Liveness signals** — tests + HTTP route handlers (edge-derived *and* joined from
  `route-inventory.json`, see [`route-inventory-roots.ts`](../src/core/services/mcp-handlers/route-inventory-roots.ts)) + `main` + config-wired files, plus the dependency graph's
  imported names (symbol-level) and imported files (module-level) for the cross-language
  "used elsewhere" signal.
- **Delete-impact** — recompute reachability with the target removed from both seeds and the
  graph, and diff against the baseline reached set.

Implementation: [`reachability.ts`](../src/core/services/mcp-handlers/reachability.ts). Tested over
a two-language fixture with known live regions, a dead orphan, a dead cluster, and a
delete-impact diff in
[`reachability.test.ts`](../src/core/services/mcp-handlers/reachability.test.ts). The
route-inventory roots, the declaration and generated-file rules, and the cross-tool invariant
*"no symbol is both in `get_route_inventory` and a `high` dead candidate"* are pinned in
[`reachability-routes.test.ts`](../src/core/services/mcp-handlers/reachability-routes.test.ts).

> Accuracy depends on a current `analyze_codebase` that includes tests and produces the dependency
> graph. Without test nodes as roots, test-only code is flagged; without the dependency graph,
> confidence is reduced and the response says so.

> **Index integrity.** When the persisted index does not reconcile against its build-time attestation —
> materially smaller than the build committed (`degraded`) or built at a different schema (`mismatched`) —
> the response carries that verdict in `confidenceBoundary.integrity` and is not marked `complete`. A
> "dead" conclusion over a half-built index is the most dangerous false negative, so "looks dead to a
> broken index" is labeled, never asserted. Re-run `analyze_codebase` to rebuild.
