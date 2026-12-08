# Cross-service API topology

OpenLore's call graph is sound up to the process boundary and then it stops. In a service-oriented or
full-stack codebase the most consequential edges are the ones static call analysis can't see: a
frontend or service calls `fetch("/api/users/:id")`, and that request is handled by a route registered
in another module — or another repository. Cross-service topology bridges that gap by projecting the
client→server relationship onto the **existing** call-graph primitives, exactly the way the IaC
subsystem projects infrastructure. No new node kind, no new edge schema, no new MCP tool, no LLM, no
runtime tracing — the existing impact/pathfinding/blast-radius tools simply see more of the graph.

## What you get

A matched outbound HTTP call site becomes a function→function edge from the **client call's enclosing
function** to the **server route handler**, labeled `http_endpoint` (distinct from a direct call). So:

- `analyze_impact` on a route handler surfaces its client callers — the blast radius of an API change.
- `find_path` can route from a client function to the handler it ultimately invokes.
- `find_dead_code` keeps a handler live because a client reaches it across the boundary.

```
loadUser()  ──http_endpoint──▶  getUser()      # GET /api/users/:id
createUser() ─http_endpoint──▶  addUser()       # POST /api/users
```

## How matching works

1. **Client extraction** (`extractHttpCalls`) reads the common client idioms in JS/TS from the
   **syntax tree** — a direct `fetch(...)`, `axios.get/post/...(...)` (or `axios({ url, method })`
   and `axios.request({ … })`), `ky.get/...(...)`, and `got.get/...(...)` — and recovers each call's
   method + path + the line it sits on. The URL must be a string or template literal; the options
   may be an inline object of **any depth** (a nested `headers: { … }` included) or a same-file
   `const` object. Options a reader cannot list — passed as a parameter, spread from another object,
   or with a `method` that is not a static string — give method `UNKNOWN`: the call still names a
   consumer of the path and matches any method, and it never produces a payload finding. No options,
   or options without a `method`, is a `GET` (the Fetch standard's default, and axios's). A call
   written inside a string or a comment is not a call. A wrapper *function* containing one of these
   direct calls is captured at that call site, so the wrapper's callers reach the endpoint
   transitively through the ordinary call graph; a wrapper *named* `fetch` (`api.fetch(…)`) is read
   as `UNKNOWN`, since its second argument is not proven to be `RequestInit`. An **aliased instance**
   (`const c = axios.create(); c.get(...)`), a URL built by concatenation or from another file, a
   `.vue`/`.svelte` file, and a different transport (XHR, gRPC, a generated binary SDK) are not
   recognized — matching arbitrary `obj.get('/x')` would be too false-positive-prone.
2. **Route extraction** recovers server route registrations: Python (FastAPI / Flask / Django, incl.
   `re_path`/`url` regex routes), Java (Spring MVC / JAX-RS), and TS/JS (Express / NestJS / Next.js
   App Router / Fastify / Hono / Koa).
3. **Normalized route key** — both sides are reduced to `METHOD + /path/template`, with path parameters
   normalized so equivalent forms reconcile: a client `` `/users/${id}` ``, a route `/users/:id`, and a
   route `/users/{id}` all collapse to `/users/:param`. Common API prefixes (`/api`, `/api/v1`, …) are
   tried with and without the prefix, so a frontend call to `/api/v1/search` still matches a router
   mounted at `/search`.
4. **The match** is exact/structural (`buildHttpEdges`, tiers `exact` / `path` / `fuzzy`). An ambiguous
   or unresolved target emits **no edge**, never a guessed one.

The handler is resolved by name, preferring the route registration's own file but falling back to a
**unique** match elsewhere — so a framework whose routing table is separate from its handler
definitions still links (Django's `urls.py` → `views.py`, or an Express app with a dedicated routes
file). A handler name that collides across files stays unresolved rather than guessed.

## The honesty contract (no edge on dynamic)

A client call whose target cannot be statically resolved — a non-literal URL (`fetch(endpoint)`), a
dynamically-constructed path, or a dynamic base URL — produces **nothing**. The bridge is built purely
from source: it never traces runtime, never calls a service, and never requires an OpenAPI/contract
document. Re-analysis of a fixed repository is byte-identical.

> The spec notes that an unresolved target is *eligible for* a known-unknowable confidence-boundary
> disclosure. That disclosure (surfacing "N client calls here are dynamic and unmatchable") is a
> deferred follow-up; today the contract is simply that a dynamic target is never linked.

## Cross-repo, under federation

Within a single repo (a full-stack monolith or a monorepo of services) the edge is local and needs no
configuration. Across a **federation** of indexed repos, a client call in repo A is linked to a handler
in repo B by matching A's client call sites against B's handler route key (`findCrossRepoClientCallers`,
the same `buildHttpEdges` matcher). `analyze_impact` on B's handler then reports A's client as a
`crossServiceConsumers` entry in its federation block — the cross-service blast radius across service
boundaries.

This is **not** "free" from federation's symbol-name resolution: a client call references a URL, not the
handler's symbol, so the name-based cross-repo resolver can never see it. The route-key bridge is the
piece that makes cross-repo cross-service impact work. The handler's route key is read from B's persisted
route inventory (`route-inventory.json`), so it resolves even when the route is registered in a different
file than the handler (Django `urls.py`→`views.py`, a separate Express routes file) — matching the
single-repo projection. (Client call sites are re-extracted from each scoped repo's source per query; a
persisted client-call index is a future optimization. A scoped repo whose index is stale relative to its
registration is skipped, never queried out of date.)

## Observability

Which languages participate is an observable fact: the `crossServiceHttp` capability in the
[language-support matrix](language-support.md) (and the `get_language_support` MCP tool) reports clients
for TS/JS, Python, and Go, and routes for TS/JS, Python, and Java. A language that backs neither reads
`·`, honestly.

Python client extraction covers module aliases, direct variables proven to come from
`requests.Session()` or `httpx.Client()`, and `httpx.AsyncClient()` aliases within their context-manager
lifetime. Go covers aliased or unaliased `net/http` convenience calls and a literal
`NewRequest`/`NewRequestWithContext` (including `http.MethodGet`-style constants) tied in the same
lexical block to `DefaultClient.Do`, a proven `DefaultClient` alias, or a proven `http.Client`
variable. Dynamic URLs/methods, conditional or out-of-scope provenance, shadowed bindings, custom
transports, and flows across functions are skipped rather than guessed. Parse or traversal-budget
failures in this optional projection are disclosed separately from primary call-graph parse health.

## Out of scope (deferred)

Non-HTTP transports (gRPC, message queues / pub-sub, GraphQL, tRPC) — each a later projector on the same
pattern; OpenAPI/contract-file-strengthened matching; request/response payload-type reconciliation
across the boundary; and a persisted per-repo client-call index for cheaper federated queries.
