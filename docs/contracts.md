# Interface contracts in the graph

OpenLore models a codebase as nodes and edges. A declared HTTP interface maps onto the same
graph: an operation is a thing code serves and calls, so it becomes a node with edges to the
code on both sides.

Because contract elements are **projected onto the existing graph primitives**
(`FunctionNode` / `CallEdge`), the graph tools see them with no change of their own: `orient`,
`search_code`, `get_subgraph`, `analyze_impact`, the SCIP export, and the federation manifest. An
operation reaches you as a typed *cross-domain neighbour* (`crossDomain.operations`), never inside
the list of code functions — it is a declaration, not something you can edit or test. `find_path`
and `trace_execution_path` walk call edges only, so they do not route through an operation.

## The mapping

| Contract concept | OpenLore graph primitive |
|---|---|
| A declared operation (`GET /v1/orders/{id}`) | a node (`FunctionNode`), `language: OpenAPI` |
| The route handler that serves it | an `implements_endpoint` edge, **handler → operation** |
| The function that calls it | a `consumes_endpoint` edge, **caller → operation** |

`name` and the node address are `<METHOD> <path template>` with the servers base path included;
`filePath` and `startLine` point at the declaration in the specification; `className` is the
dialect (`OpenAPI` or `Swagger`); `signature` carries the `operationId` when the document
declares one.

Formats read: **OpenAPI 3.0 / 3.1** and **Swagger 2.0**, YAML or JSON. A file is a candidate when
its extension is `.yaml` / `.yml` / `.json` and it carries a top-level `openapi` or `swagger` key.

## A declaration is not a code unit

A contract node is excluded from every candidate set that ranks source code — hub functions,
entry points, `find_dead_code`, `report_coverage_gaps`, `briefing_since` — and a contract edge
never changes a function's fan-in or fan-out. Projecting a specification therefore changes no
structural metric of the code.

One conclusion does change, and deliberately: a handler that serves a declared operation is
**invoked from outside the code** — by whoever calls that endpoint, in this repository or outside
it — so it is a reachability root rather than a dead-code candidate. A handler no specification
declares is unaffected.

## Matching is literal

No name similarity, no embeddings, no prefix guessing.

- **Handler → operation.** The route's method and normalized path must equal the operation's. A
  router is often mounted *under* the servers base path, so a route also matches the path as
  declared under `paths` — but only when it carries a literal segment and exactly one operation
  across every specification has that method and declared path.
- **Caller → operation.** Same rule, plus one step: a call writes a value where the specification
  writes a parameter (`/v1/orders/7` against `/v1/orders/{id}`), so a concrete path binds to the
  one declared template that accepts it, segment by segment. An exactly declared path always
  wins over a template the same path could fill, and a path that fills two different templates
  binds nothing.
- A wildcard-method registration (`app.use`, `app.all`) declares no one operation, so it matches
  nothing.

## Everything unbound is disclosed

The projection never implies absence. The build result carries:

| Disclosure | Means |
|---|---|
| `unmatchedOperations` | Declared, but no indexed route serves it and no indexed call consumes it |
| `unmatchedRoutes` | Registered, but no declared operation matched it |
| `unresolvedBindings` | A route or call that *did* match an operation, whose handler or caller resolved to no single indexed function |
| `unreadSpecifications` | The file declared itself a specification and could not be read, with the reason |
| `unboundClientCalls` | The call's method or path is not literal, its host is not one this specification declares, its address is ambiguous, or no operation declares it |
| `ambiguousAddresses` | A method and path that name more than one declared operation, so nothing binds to them |
| `notAssessed` | Why an "unmatched" conclusion is **withheld** rather than drawn |
| `truncations` | Every cap the projection stopped at, with what it saw |

Each list is bounded and carries its exact `total`, so a disclosure never becomes the thing that
blows up the artifact carrying it.

A specification that fails to parse is therefore *unread*, never read as "declares nothing" — and
while anything is unread, degraded, or past a cap, nothing is called unmatched at all:
`notAssessed` says why. `find_dead_code` repeats the part that bears on liveness, because an
unresolved binding means a declared handler can still look dead.
`certify_service_contract` is the conclusion-shaped view of the same parity, with breaking-change
verdicts; the `contracts` line in `orient` and `blast_radius` names the operation a handler in
scope serves.

## When it is computed

The projection runs during `openlore analyze`, with the rest of the graph. A specification is not
source code, so a subset rebuild — the watcher's per-file pass, or a shard-scoped re-analysis —
does not re-project it, exactly as it does not re-project an infrastructure manifest. Contract
edges are therefore **preserved**, not deleted, when a bound handler's own file is rebuilt: a save
cannot silently drop the binding. Run `openlore analyze` to refresh the operations after a
specification changes.

## Named schemas as nodes

Each named schema a specification declares — `components/schemas` in OpenAPI 3, `definitions` in
Swagger 2 — is a graph node, and `references_schema` edges connect an operation to the schemas it
names and a schema to the schemas its own definition names:

```
implements_endpoint : createOrder -> POST /v1/orders
references_schema   : POST /v1/orders -> #/components/schemas/Order
references_schema   : POST /v1/orders -> #/components/schemas/OrderInput
references_schema   : #/components/schemas/Order -> #/components/schemas/Customer
```

That shape is the point: a schema shared by twenty operations is **one node with twenty inbound
edges**, so "what does changing `Order` touch?" is a graph question, and a handler reaches the
schemas of its own contract through the operation it serves.

**Per-field nodes are deliberately not projected.** A large document has thousands of fields, and
the question they would answer — did this property's type or requiredness change — already
belongs to `certify_service_contract`'s verdict. The named schema is the reusable unit.

Edges are **direct only**; the transitive closure is the graph's to walk rather than a list
duplicated on every node. A cycle terminates, each edge drawn once. A `$ref` naming something the
document does not declare — an external reference, or a name that does not resolve — draws no edge
and is disclosed; nothing is invented for it. The number of projected schemas is bounded, and a
document past the cap says so rather than projecting part of its schemas silently.

A `references_schema` edge is a declaration binding, so it contributes to no function's degree, no
entry-point or hub classification, no file-level dependency ranking and no layer violation —
verified as a difference between two builds of the same code, one with the specification and one
without.

## Protobuf

Every `.proto` file is read as a **proto3** schema. A file with no `syntax` statement is proto2 by
the language's own rule, and an `edition` file follows other rules again; both are listed as
unread, with that reason, never read as declaring nothing. The reader is a small tokenizer
written for this — no `protoc`, no grammar, no network.

| Protobuf concept | OpenLore graph primitive |
|---|---|
| An RPC (`rpc GetOrder`) | a node named by its gRPC method path, `/orders.v1.OrderService/GetOrder`, `language: Protobuf` |
| A message or enum | a node named by its full name, `orders.v1.Order` |
| The request and response types of an RPC; the message and enum types of a message's fields | `references_schema` edges |
| The method a registered server implementation defines | an `implements_endpoint` edge, **method → RPC** |

Type names are resolved with protobuf's own scoping rule, across every `.proto` file read: the
first part of a name is looked up from the innermost scope outward, and a leading dot means "from
the root". A file sees only its own declarations and those of the files it imports (plus what they
re-export with `import public`); an import path matches a read file whose path ends with it. So
adding an unrelated file whose package shadows a scope never changes what an untouched field
resolves to. A name declared in two visible files binds nothing, and a type imported from outside the
repository (`google.protobuf.Timestamp`) draws no edge — both are disclosed. Fields are not nodes,
for the same reason as above.

### Which code serves an RPC

A gRPC server is wired up at **one call that names both the service and its implementation**, in
code the generator emits for every language. That call is the evidence the edge rests on:

| Runtime | Registration | The RPC `GetOrder` is served by |
|---|---|---|
| Go | `pb.RegisterOrderServiceServer(s, &orderServer{})` | the method `GetOrder` of `orderServer` |
| Python | `orders_pb2_grpc.add_OrderServiceServicer_to_server(OrderServicer(), server)` | the method `GetOrder` of `OrderServicer` |
| Node (grpc-js) | `server.addService(proto.orders.v1.OrderService.service, { getOrder })` | the function the map names under `GetOrder` or `getOrder` |
| Node (grpc-js) | `server.addService(…, new MyHandlers())` | the method `getOrder` of `MyHandlers` |
| Node (grpc-js) | `const impl = { getOrder }; server.addService(…, impl)` | the function the literal names, as if written at the call |

The rules refuse rather than guess:

- The implementation must be written **at the registration**: `&orderServer{}`, `OrderServicer()`,
  an object literal, `new MyHandlers()`. A variable or a factory call (`NewServer()`,
  `makeHandlers()`) names no type, so the registration is disclosed as `not-literal`.
- One Node exception, because the file settles it: a **bare local name** passed to `addService` is
  read as the object literal it was bound to, when this file binds it exactly once — one unindented
  top-level `const`/`let`/`var` whose initializer is an object literal, with no later assignment to
  the name or one of its members, no `Object.assign` onto it, no computed access, no `delete`, and
  no import of that name. This is the shape every official grpc-node example uses. Anything else —
  bound twice, bound inside a function, reassigned, imported, or bound to a call's result — keeps
  the `not-literal` disclosure. `new Impl().wrap()`, `new Impl(c).handlers`, `this.handlers` and
  `impl.handlers` name a value, not a type, and stay disclosed too.
- A service named by two packages, or declared in two files, binds nothing (`ambiguous-service`).
  A service no file read declares — its `.proto` lives in another repository, or in a file that
  could not be read, which the detail then says — is `unknown-service`. A Node service path of
  three or more parts (`proto.billing.v2.PaymentService`) binds only to a declared full name it ends
  with; a one- or two-part path (`services.PaymentService`) states no package, so it falls back to
  a service of that simple name declared exactly once.
- The implementing method is looked for only where the registration's own scope says the type
  is. Go: a bare `orderServer` is in the registration's own package (its directory) and nowhere
  else; `v2.OrderServer` is in another package whose directory is named `v2`. Python: a bare class
  is in the registration's file or, failing that, the only one anywhere; `servicer.OrderServicer` is
  in a module named `servicer`. Node: the registration's file, else — only when the file imports
  that handler — the only one anywhere. Two candidates in that scope bind nothing
  (`ambiguous-implementation`); a lone candidate outside it is never taken. For Go and Python the
  type's location is settled once per registration: a type defined in two places makes the whole
  registration ambiguous, so no RPC binds to whichever place alone happens to define its method.
- Generated stubs are never candidates (Python's `*_pb2_grpc.py` holds a client class named exactly
  like the service), and once a Python servicer class is found in the registration's own file, an
  RPC it does not implement is not looked for elsewhere. Inheritance is not followed: a method
  defined on a base class in another file is not bound.
- A Go or Python registration none of whose methods is found where it may be, and a Node map entry
  whose handler is neither defined nor imported in the registration's file, are
  `implementation-not-found`.
- A Node handler imported into the registration's file binds only in the module it was imported
  from. A **declared** path alias is followed: a tsconfig/jsconfig `compilerOptions.paths` entry or
  a `package.json` `imports` subpath, and only when exactly one mapping matches the specifier, it
  names exactly one target, and that target is exactly one indexed module. Two mappings matching, a
  fallback list, a value that is not an array of strings, a target climbing above the repository
  root, or a conditional `imports` object leave the specifier unresolved and disclosed. A webpack,
  jest or vite alias is arbitrary JavaScript and is never read; a tsconfig's `extends` chain is not
  followed, so a config that inherits its `paths` declares none here. A real package binds nothing.
- A Node class instantiated at the registration is looked for in the registration's own file, or —
  when the class name is imported — only in the module it was imported from (one barrel re-export
  followed). A default or whole-module import does not name the class it holds, so it binds
  nothing; `new ns.MyHandlers()` binds only when `ns` is an imported namespace. As for Go and
  Python the class's location is settled once per registration: a class of that name in two places
  makes the whole registration `ambiguous-implementation`.
- Node keys match the RPC name, its lower-camel form, or grpc-js's lodash `camelCase`
  (`GetHTTPStatus` → `getHttpStatus`).
- Node's static-codegen form, `addService(services.GreeterService, { … })`, is read too, and binds
  only when it names a declared service — `addService` is a common method name.
- Registrations in comments, strings and test files are not read, and generated stubs are skipped:
  they define the registration function rather than call it.
- Other styles are not read: Go `s.RegisterService(&pb.X_ServiceDesc, impl)`, Python keyword
  arguments, and quoted keys in a Node implementation map. Their RPCs stay in `unboundRpcs`.

What did not bind is in the build result: `unresolvedRegistrations` (with the reasons above) and
`unboundRpcs`. Registrations are read in **Go, Python and Node only**, so an RPC served from Java
or C# is in `unboundRpcs` too: that list means "not bound", never "not implemented". gRPC client
calls are not read, so a protobuf RPC has no `consumes_endpoint` edge.

A method that serves an RPC is invoked from outside the code, so — like an HTTP handler — it is a
reachability root rather than a dead-code candidate. A registration that bound nothing leaves its
implementation unrooted, so `find_dead_code` names it under `contractRootsNotAssessed`. What is
said after the fact and withholds nothing — a type imported from outside the repository, an
`extend` block — is under `notes`, not `notAssessed`.

Registrations are read when the repository is analyzed. Like a specification, they are not
re-read by the watcher's per-file rebuild, so run `openlore analyze` after changing which type a
registration names.

### Breaking changes

`certify_service_contract` compares the `.proto` files of two revisions with protobuf rows in the
same closed rule table. A field's **number** is its identity on the wire, so fields are matched by
number:

| Change | Class |
|---|---|
| A field renamed (same number) | `dangerous` — the binary wire still works; JSON and text formats do not |
| A field's number, type, or label (singular / repeated / map) changed; moved into or out of a `oneof` | `breaking` |
| A field removed without reserving its number | `breaking` — a later field can reuse the number with another type |
| A field removed with its number reserved | `dangerous` |
| A field added on a number or name the previous revision reserved | `breaking` |
| A reservation removed | `dangerous` |
| `optional` added or removed | `dangerous` |
| Two fields' numbers swapped, or a field moved to another number | `breaking` (`field-number-changed`) |
| An enum value removed (`breaking`, or `dangerous` when its NUMBER is reserved), renumbered (`breaking`), added (`non-breaking`) | as stated |
| An enum value renamed, or an alias removed while its number stays | `dangerous` (`enum-value-renamed`) |
| An enum value newly deprecated | `dangerous` |
| An RPC removed, its request or response type changed, its streaming changed | `breaking` |
| An RPC or a field newly deprecated | `dangerous` |
| A message or enum removed | `breaking` |
| A field option other than `deprecated` (`json_name`, `packed`, a custom option) | `potentially-breaking` |

Messages and RPCs are matched by full name across files, so moving a message to another file is
not a change; renaming the package changes every wire name, so everything is removed and added.
A gRPC finding names no consumer — client call sites are not read — and says so.

## GraphQL

Every `.graphql`, `.graphqls` and `.gql` file is read with a hand-written SDL reader. A file that
holds only operations and fragments is a **client document**, not a schema: it is listed under
`skippedCandidates` with that reason. Schema files are merged into **one schema per project**, as
one server sees them — `extend type Query { … }` in another file of the same project adds to
`Query`; a type two files of the same project define is ambiguous and binds nothing. A type only ever extended — a Federation 1 subgraph's
`extend type Query` and `extend type User @key(…)` — is this repository's contract and is compared
as one. When any file defines `schema { … }`, the roots are exactly the ones it names.

| GraphQL concept | OpenLore graph primitive |
|---|---|
| A root field (`order` on the query root) | an operation node `Query.order`, `language: GraphQL` |
| An object, interface, input, enum, union or scalar type | a node named by the type, `Order` |
| The types a field, an argument, a union member or an implemented interface names | `references_schema` edges |
| The function a resolver map names for a root field | an `implements_endpoint` edge, **function → operation** |

Directives other than `@deprecated` are outside the model: each one is named in the projection's
`notes`, and hashed so a change to one is graded `potentially-breaking`, never "no change".

### Which code resolves an operation

A schema-first server names the function behind each root field in one literal place:

| Runtime | Resolver map | `Query.order` is resolved by |
|---|---|---|
| JS/TS (Apollo, Yoga, graphql-tools) | `{ Query: { order: getOrder } }`, `const Query = { order() {…} }` | `getOrder`, or the method itself |
| Python (Ariadne) | `@query.field("order")` on `def resolve_order`, `query.set_field("order", fn)` | the decorated or named function |

The same refusals as for gRPC apply. A named function binds in the map's own file — a top-level
function or a method written in the map, never a class method, and never the member of a local
object (`repo.find`); an IMPORTED one
binds only in the module it was imported from (by its exported name) — never a same-named function
elsewhere, and a package or path-alias import binds nothing (`implementation-not-found`). An arrow
function or lambda is `inline-implementation`; two candidates are `ambiguous-implementation`; a
spread, or a root set from a variable or a call (`Query: queryResolvers`), is `not-literal`; a key
the schema does not declare is `unknown-field`. Apollo's `x: { subscribe: fn }` binds `fn`.

Not every `Query: {…}` is a server's. Client configuration is skipped: a file importing a GraphQL
client (`@apollo/client`, `urql`, Relay…) and no server, and objects inside client constructors
(`cacheExchange`, `ApolloClient`, `InMemoryCache`) or under client keys (`typePolicies`, `updates`,
`optimistic`), and permission and middleware maps (`graphql-shield`, `graphql-middleware`). So are TypeScript resolver TYPES (`interface Resolvers { Query: … }`), stories and
mocks, and a `const Query = {…}` in a file that is not about resolvers. Maps in comments, strings,
test files and `*.generated.*` files are not read, and neither are schemas under test or fixture
paths — a fixture's `type Query` would make the real root ambiguous. A root type defined in two
files of the same project is reported as not assessed, which `find_dead_code` repeats.

An import is followed one level through a barrel (`export * from './feature'`, `export { a as b }
from …`, a Python package's `__init__.py`); when the module is indexed but does not define or
directly re-export the name, the detail says so. A file that writes its OWN schema inline
(``typeDefs: `type Query {…}` ``, Ariadne `gql("""…""")`) serves that schema, so its maps are not bound
to the repository's SDL; neither are files importing a mocking library (`msw`,
`@graphql-tools/mock`). A schema inside a Relay project's own directory that its config names (`"relay": { "schema": … }`)
is the compiler's copy of a server's schema, and a file whose types sit beside `@client`
operations is Apollo local state: `analyze` reads neither as this repository's contract, and lists
both under `skippedCandidates`. `certify_service_contract` never drops a schema on a config's say-so —
it grades the file and names the config that named it in its boundaries.

### Which project a schema belongs to

GraphQL's namespace is global to a **server**, not to a repository. A schema's universe is its
nearest enclosing **project root**: the closest ancestor directory holding a `package.json`, a
`relay.config.json`, a `graphql.config.{json,yml,yaml}`, a `.graphqlrc.{json,yml,yaml}` or a
`.graphqlconfig` — the repository root when there is none. Type and field identity resolves inside
one universe, so two unrelated projects that each declare `type Query` do not void each other.
Nothing is parsed to decide this: a `package.json` that is not valid JSON still marks its directory.

| Situation | Answer |
|---|---|
| `packages/a/schema.graphql` and `packages/b/schema.graphql` each declare `type Query` | two universes, both graded |
| `packages/a/schema.graphql` and `packages/a/nested/copy.graphql` both declare `type Query` | one universe, still **not assessed** |
| A schema with no `package.json` above it | the repository root's universe |
| Several versioned definition files in ONE directory that redefine the same types | one universe, still **not assessed** |

The partition is stated in `boundaries`, so the answer is checkable. A project root that exists at
only one of the two revisions is honored on both when the other revision has no schema under it — a
package added or removed with its own schema moves no type between universes. When the other
revision DOES have a schema under it, the root is **ignored on both**, and said so: honoring it would
move a type between universes and read as one type removed and another added. Certify and `analyze`
recognize the same markers, the bare `.graphqlconfig` included. A `relay.config.js`-only project
(no manifest) falls back to the enclosing universe — the pre-partition answer, never a narrower one.
Past 2,000 project roots, the deepest are dropped, which only ever widens a universe; a schema more
than 40 directories deep belongs to the deepest project root above it (the repository root when
none is). Both are disclosed.

### What a duplicate declaration withholds

A duplicate field, enum value or argument makes **that type** unassessable — which definition wins
is not knowable — and nothing else. The type is withheld from the merged namespace and named with
its reason; every other type in the same document is read and graded. The repeated declarations are
kept for comparison, so a change to one is still reported `schema-unassessed`, never silent. In an
`extend`, only the duplicated field or enum value is set aside: the extension's other declarations
are folded in as usual (none of them reads as removed), and the set-aside element is reported
`schema-unassessed` when it changed. (A duplicate argument on a `directive` definition, whose
namespace is the whole document, still refuses the file.)

Resolvers of ordinary TYPE fields (`Order: { customer }`, `@order.field("customer")`) are not
bound: a type field is not a node.

Known boundaries, disclosed where they bite: a schema a frontend vendors for graphql-codegen or
`apollo.config.js` is graded as this repository's contract — now with a boundary line naming that
config (see *Schema provenance and discovery exclusions* below); an Ariadne bindable created
in one module and decorated in another is not followed (its operations stay unbound); a map in a
directory holding an inline schema is not bound to the repository's SDL; and an operation two maps
bind keeps both edges, with a note naming it. Code-first servers (Strawberry, Graphene, Nexus,
gqlgen) have no resolver map, so their operations are listed in `unboundGraphqlOperations` — "not
bound", never "not served".

### Schema provenance and discovery exclusions

A codegen output or a vendored copy of someone else's contract used to be graded as this
repository's own, silently. It is now **disclosed, never dropped** — a verdict that drops a schema
is a gate bypass, and a provenance signal is a guess, so it only annotates.

Each graded schema's `specs` entry carries `provenance` when a rule matched:

| Rule | `matched` | `certainty` |
|---|---|---|
| A generator header in the file's bounded head (`# @generated`, `Code generated … DO NOT EDIT.`, `AUTO-GENERATED FILE`, …) | the marker id, e.g. `at-generated` | `declared` |
| A path pattern: `__generated__/`, `generated/`, `*.generated.*` | that pattern | `path-pattern` |
| A vendored path: `node_modules/`, `vendor/`, `vendored/`, `third_party/` | that pattern | `path-pattern` |

The marker ids and pattern names are the [generated-file guard](generated-files.md)'s own
vocabulary; a `path-pattern` guess is never reported as `declared`, and a header is looked for in
a bounded head of the file, never in a 10 MB schema whole.

A client-toolchain config that names a schema — Relay (`package.json` `"relay"`, `relay.config.*`),
Apollo (`apollo.config.*`), graphql-config (`graphql.config.*`, `.graphqlrc*`) or GraphQL Code
Generator (`codegen.*`) — produces one boundary line naming that config and the schema. A config is
read for **one literal schema path inside its own directory**: a value that climbs out
(`../schema.graphql`), a URL, an interpolation or a glob is never claimed, because a config in this
repository must not let OpenLore speak for someone else's schema — or stop speaking about this
repository's own. On the `analyze` side a Relay copy is still dropped (and listed under
`skippedCandidates`); `certify_service_contract` drops nothing on any config's say-so.

Discovery excludes `node_modules/`, `vendor/`, `dist/`, `build/` and `.git/` — for **untracked
files only**. A tracked file is part of the repository by definition, and the blanket rule deleted
four hand-written Google API protos (`google/devtools/build/v1/build_events.proto` and friends)
from certify because `build/` appears in their path. `node_modules/` is the one named exception
applied to tracked files too: a committed dependency tree is genuinely another project's contract.
Either way the exclusion is named in a `boundaries` line with the count and the first few paths,
and the same rule runs on the base revision, so an exclusion never reads as an addition or a
removal.

### Breaking changes

Operations are matched by root **kind** and field name — a client writes `query { order }`, never
the root type's name, so renaming `Query` to `RootQuery` is not a change. Nullability follows
variance:

| Change | Class |
|---|---|
| An operation or a field removed; an argument removed | `breaking` |
| An output made nullable (`String!` → `String`), or a type changed | `breaking` |
| An output made non-null (`String` → `String!`), including inside a list | `non-breaking` |
| An argument or input field made required, or a required one added | `breaking` |
| An argument or input field made optional, or an optional one added | `non-breaking` |
| A non-null argument or input field losing its default (it is now required) | `breaking` |
| A default value added, changed or removed otherwise (compared canonically: `{a: 1, b: 2}` = `{b: 2, a: 1}`, `1` = `1.0`) | `dangerous` |
| An enum value or union member added (a client switching over it may not handle it) | `dangerous` |
| An interface newly implemented | `dangerous` |
| An enum value or union member removed; an interface no longer implemented | `breaking` |
| A directive definition removed, a location removed from it, `repeatable` removed, or a required argument added | `breaking` |
| Deprecation of an operation, field, argument or enum value | `dangerous` |
| A directive other than `@deprecated` used on an element or on `schema` changed | `potentially-breaking` |
| A type or root defined in two files (on either side), or roots named differently by two files | `potentially-breaking` — not compared |

A GraphQL finding names no consumer — client operations are not read — and says so.

## Generated clients

A generated API client builds its URL from a base variable —
`fetch(`${BASE}/orders/${id}`)` — so the HTTP projection extracts no literal path and binds
nothing by path: the operation it calls reads as consumed by no one, which is false. Its method
name, though, *is* the `operationId`, an exact identifier rather than a resemblance.

So where a module's **header names a specification** as the source it was generated from, a
function in that module whose name is exactly an `operationId` of that specification is linked to
that operation with a `consumes_endpoint` edge.

A wrong edge is worse than a missing one, so the header declaration carries the whole safety of
the rule and is held to three conditions — each one closing a wrong edge found by review:

| Condition | What it stops |
|---|---|
| The reference is in a **comment** in the header | A loader that reads the specification at runtime, a fixture path, a string constant. |
| The same line carries a **generation marker** (`@generated`, `generated from`, `DO NOT EDIT`, …) | `// See api/openapi.yaml for the wire contract these mirror.` on a hand-written module. |
| The reference matches on **path boundaries** | `api/openapi.yaml` naming `third-party/stripe/openapi.yaml` — `openapi.yaml` is the common filename, and a substring test bound a client to a vendored spec, making the graph assert the repository called Stripe. |

Projected declarations are not candidates either: a Bicep `var getOrder` in a file whose header
named the specification was otherwise bound, linking a declaration to a declaration. Nor are test
modules, whose fixtures mention a specification for conformance and whose helpers collide readily
with a short `operationId` such as `list`.

Where the name matches more than one function node, or a document declares one `operationId`
twice, nothing binds and the case is disclosed in `unresolvedGeneratedBindings`. Two same-named
functions in ONE module collapse to a single graph node before the guard sees them, so that case
binds the surviving node.

Such an edge records `synthesizedBy: 'operationId'`, because it has **no literal call site by
construction** — that is why it is bound by name. `verify_claim endpoint-consumed` reads that
provenance and confirms the consumption instead of reporting a snapshot disagreement it would
otherwise infer from finding no call text.

The edge's evidence is a comment in a code file, which the watcher does re-read — but the watcher
never re-projects contracts, and contract edges are preserved across a subset rebuild. So
deleting a `@generated from …` header does not drop the binding until the next `openlore
analyze`.

## Consumers in other repositories

A service's consumers are usually **not in its own repository**, so a breaking verdict computed
from this repository alone says "no matched caller found in this repository" for exactly the change most worth
stopping. Pass `federation: true` (or `--federation`) and `certify_service_contract` also censuses
the client call sites of the indexed siblings in `.openlore/federation.json`, reporting each hit
against the sibling's **registry name** — its stable id — never a path on this machine.

A finding then distinguishes three states, which the single in-repo answer collapsed:

| State | What the finding says |
|---|---|
| Called here | `called from src/client.ts:12` |
| Called only in a sibling | `no matched caller found in this repository; called from web:src/client.ts:4` |
| Called in neither | `no matched caller found in this repository or in 3 censused sibling repositories, with 1 not censused` |

The third is the one that must not read as proof of safety, so it names how many siblings were
censused, how many were only **partly** scanned, and how many were not censused at all. A match is
literal, so the finding never says no caller exists: when a source line mentions the path (matched
segment by segment, with `{param}` matching any segment) and no call site was matched there, the
finding adds `but 2 line(s) mention the path without a matched call site (for example
src/api.ts:7)`. The `endpoint-consumed` claim is then `unverifiable`, not `refuted`.

The same consumer rule applies across repositories as within one — and getting this wrong is how
a tool accuses an innocent repository:

| Rule | Why |
|---|---|
| A call counts only if its URL is host-less or names a declared `servers` host | Across repositories a host mismatch is the *normal* case. Without this, a sibling's call to another vendor on the same path was reported as consuming your operation, inside an error finding. |
| An all-parameter path (`/{tenant}/{id}`) is excluded and disclosed | It matches almost any URL of that segment count — a Stripe call and a GitHub call were both reported as consumers. |
| Only `breaking` and `dangerous` addresses are censused | The same scope the in-repository join uses; no finding asks about the rest. |
| Sibling directories are compared by canonical path | Otherwise the repository under certification is censused as its own sibling (`/tmp` vs `/private/tmp`), and two names for one directory count every call site twice. |
| Every repository-derived string is screened | A registry name is attacker-influenced text; an instruction-shaped one was being served verbatim through the boundary list. |

`federationCensus` reports `repos`, `partial` and `skipped` — a sibling that is missing,
unindexed, stale or unbaselined is **named as not censused**, never counted consumer-free; one
whose scan hit a file cap is named as partly scanned; a registry name you asked for that does not
exist is reported rather than ignored; and a registry that cannot be read is named rather than
answered as though you had not asked.

Consumers come back as one bounded top-level `federatedConsumers` list with an exact omitted
count, each entry tagged with its operation address. Nested per changed element they were
unreachable to the response trimmer, and a 200-operation change blew the byte budget and replaced
the whole verdict with a cut JSON string. Without the flag, the tool says plainly that consumers
outside this repository were not assessed.

## Editing a specification

A specification is not a call-graph node and declares no handler of its own, so a diff that edits
only `openapi.yaml` used to brief an agent on nothing at all: no impacted symbols, no tests, no
contracts. `blast_radius` now carries a `changedContracts` field for exactly that diff — the
elements the changed specifications declare, and for each one the indexed handler that serves it
and the in-repo call sites that consume it. Consumers are read from the whole repository, not from
the diff, because a specification change affects callers the diff never touched.

It is a blast radius, not a verdict. It does not compare against a base revision and does not
grade the change; `certify_service_contract` with a base ref owns that conclusion, and the field's
note says so.

Honesty rules, the same as everywhere else here. `unbound` is the only new claim the field
makes, so it is the one held hardest: an element is `unbound` only when **nothing stood in the
way of seeing a binding** — a concrete-method route is indexed, no route matched it ambiguously,
the consumer scan ran and was not capped, and its path is not all-parameter. Each of those is
otherwise disclosed as not assessed. Specifically:

| Situation | Why `unbound` is withheld |
|---|---|
| No route inventory | No index is not no handler. |
| Every indexed route has a wildcard method (Django) | Such a route cannot be matched to an operation, but it may well serve it. |
| Several routes match one operation | It is ambiguous, not unbound; the candidates are named and no single handler is. |
| The operation path is all parameters (`/{kind}/{id}`) | It matches too broadly to attribute either a handler or a caller. |
| The consumer scan was capped or failed | Absence of evidence, not evidence of absence. |

A call site counts as a consumer only when its literal URL has no host (relative — this service)
or a host the specification's own `servers` declares; a call to another vendor on the same path
shape is not a consumer, and the count of such calls is disclosed. `servedBy` is read from the
route inventory as of the last `analyze`, which the field says, since a handler added since then
is not reflected. The consumer scan reads TypeScript, JavaScript, Python and Go, which it also
says. A changed specification that cannot be parsed, cannot be read, was never examined under the
scan cap, or parses with no operation the reader recognizes is named rather than dropped.

## Not read

Per-FIELD nodes (named schemas are projected; individual properties are not); gRPC client calls
and GraphQL client operations as consumers; code-first GraphQL servers (no SDL); registry or
network fetches; runtime traffic; contract tests; code generation; any LLM.
