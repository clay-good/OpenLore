## Configuration

> This page documents `.openlore/config.json`. For the LLM **provider** table (keys, env vars,
> default models), see [providers.md](providers.md). To list opt-in features and how to enable each,
> run `openlore features`.

`openlore init` creates `.openlore/config.json`:

```json
{
  "version": "1.2.0",
  "projectType": "nodejs",
  "analysis": {
    "maxFiles": 500,
    "includePatterns": [],
    "excludePatterns": []
  },
  "generation": {
    "model": "claude-sonnet-4-20250514",
    "domains": "auto"
  }
}
```

### Spec sources

OpenLore needs no spec folder. Two keys point it at specs you already keep; both are optional.
Spec Kit, BMAD, plain requirement files and test titles are found without configuration; what is
read, and the limits, are in [spec sources](spec-sources.md).

| Key | Type | Meaning |
|---|---|---|
| `openspecPath` | string | The OpenSpec folder. `init` writes it only when it finds an OpenSpec corpus or you pass `--openspec-path`; without it, readers use `openspec`. |
| `adrPaths` | string[] | Folders of architecture decision records, read-only. Each must be inside the repository (no absolute path, no `..`); an entry that is not is named in the config check and ignored. `orient`, `search_specs` and `verify_claim` read them, with `docs/adr` and `docs/decisions`, which are read without this key. |

With no spec source, spec answers say `no spec source found (looked for: …)` instead of an empty or
failed result; code answers work in full.

### Workspace shards

`analyze` detects monorepo package boundaries from existing manifests. Usually no configuration
is needed. To replace detection with explicit repository-relative roots, add:

```json
{
  "workspace": {
    "shards": [
      { "name": "payments", "root": "services/payments" },
      { "name": "web", "root": "apps/web" }
    ]
  }
}
```

After one full analysis, `openlore analyze --shard payments` recomputes that package and every
outside call site whose resolution may change. Files matching no configured root belong to the
nameable `root` shard. Boundaries partition the corpus after `analysis.includePatterns` and
`analysis.excludePatterns`; they never widen it. The scoped receipt is
`.openlore/analysis/workspace-shards.json`. See [Analyze options](cli-reference.md#analyze-options).
Configured names and roots must be non-empty and unique; `root` is reserved. OpenLore bounds
workspace declarations to 2,000 manifest patterns and 5,000 resolved shards so repository-owned
metadata cannot turn discovery into an unbounded scan.

### Repository vocabulary expansion

Keyword search mines a deterministic abbreviation and co-occurrence vocabulary from the
repository during `openlore analyze`. A verified vocabulary is applied only to queries: it does
not add terms to the BM25 corpus or change index size. Results with an original query-term match
always rank ahead of expansion-only results, and responses name only expansion terms that actually
scored. The served mode is `keyword+vocabulary`; if the artifact is missing, stale, invalid, or
disabled, OpenLore serves ordinary `keyword` mode.

Expansion is enabled by default. Disable it without rebuilding the index:

```json
{
  "retrieval": {
    "vocabularyExpansion": false
  }
}
```

Disabling expansion restores ordinary keyword ranking. Semantic retrieval remains the higher-recall
path; `openlore status` and `openlore doctor` name it in both keyword modes. Agent responses report
`retrievalMode` only, with no advice to change it.
`openlore prove --estimate` reports a separately labeled recall@10 comparison over up to 100 of the
repository's own symbol/doc-comment pairs; it is not an agent-cost benchmark.

### Environment Variables

| Variable | Provider | Description |
|----------|----------|-------------|
| `ANTHROPIC_API_KEY` | `anthropic` | Anthropic API key |
| `ANTHROPIC_API_BASE` | `anthropic` | Custom base URL (proxy / self-hosted) |
| `OPENAI_API_KEY` | `openai` | OpenAI API key |
| `OPENAI_API_BASE` | `openai` | Custom base URL (Azure, proxy...) |
| `OPENAI_COMPAT_API_KEY` | `openai-compat` | API key for OpenAI-compatible server |
| `OPENAI_COMPAT_BASE_URL` | `openai-compat` | Endpoint; loopback servers need no key |
| `OPENAI_BASE_URL` | `openai-compat` | Standard endpoint alias; uses `OPENAI_API_KEY` |
| `OLLAMA_HOST` | `openai-compat` | Ollama host; appends `/v1` |
| `OPENROUTER_API_KEY` | `openai-compat` | Selects OpenRouter's HTTPS endpoint |
| `OPENAI_COMPAT_MODEL` / `OPENAI_MODEL` | `openai-compat` | Model ID for the selected server or router |
| `OPENLORE_MODEL` | any | Overrides the configured generation model |
| `OPENLORE_GENERATION_PROVIDER` | any | Explicit generation provider selection |
| `GEMINI_API_KEY` | `gemini` | Google Gemini API key |
| `COPILOT_API_BASE_URL` | `copilot` | Base URL of the copilot-api proxy (default: `http://localhost:4141/v1`) |
| `COPILOT_API_KEY` | `copilot` | API key if the proxy requires auth (default: `copilot`) |
| `EMBED_BASE_URL` | embedding (remote) | Base URL for a remote OpenAI-compatible embedding API (e.g. `http://localhost:11434/v1`) |
| `EMBED_MODEL` | embedding (remote) | Remote embedding model name (e.g. `nomic-embed-text`) |
| `EMBED_API_KEY` | embedding (remote) | API key for the remote embedding service (defaults to `OPENAI_API_KEY`) |
| `EMBED_SKIP_SSL_VERIFY` | embedding (remote) | Set to `1`/`true` to skip TLS certificate verification for **embedding** requests only (self-signed internal server). See [Self-signed certificates](#self-signed-certificates) |
| `LLM_SKIP_SSL_VERIFY` | LLM providers | Set to `1`/`true` to skip TLS certificate verification for **LLM** requests only. Equivalent to `--insecure`, but reaches the paths that never see a command line (the `openlore mcp` daemon, the pre-commit decisions gate) |
| `NODE_EXTRA_CA_CERTS` | -- | Path to a PEM **CA** certificate to trust in addition to the system roots. Preferred over either skip flag: it makes the certificate verify rather than disabling the check |
| `DEBUG` | -- | Enable stack traces on errors |
| `CI` | -- | Auto-detected; enables timestamps in output |
| `OPENLORE_NO_AUTO_ANALYZE` | -- | Disable the MCP server's cold-start self-bootstrap (no background index build on first run) |
| `OPENLORE_NO_UPDATE_NOTIFIER` | -- | Silence the passive "update available" banner (`NO_UPDATE_NOTIFIER` is also honored) |
| `OPENLORE_SKIP_POSTINSTALL` | -- | Suppress the post-install next-step hint |
| `OPENLORE_LLM_LOGS` | LLM commands/API | Set to exactly `1` to persist redacted prompts and responses under `.openlore/logs/`; disabled by default, new opted-in logging is bounded to six files or 300 MB (older logs are pruned on the next opted-in save) |
| `OPENLORE_NO_WORKERS` | `analyze` | Run per-file extraction on a single thread instead of the worker pool. Both lanes produce byte-identical analysis output, so this only costs wall-clock — set it to isolate a worker-related problem, or in an environment where extra threads are unwelcome. A worker never gets the last word on a file: anything it reports as empty, or as a parse failure, is re-extracted on the main thread, so a `parse-failure` in `parse-health.json` always rests on the main thread's own attempt. If analyze ever prints a lane defect ("extraction worker reported a parse failure for N file(s) that the main thread extracted fine"), the facts are still whole — set this flag to skip the pool, and please report it |
| `OPENLORE_NO_FACT_CACHE` | `analyze` | Re-extract every file instead of reusing the per-file extraction cache, exactly as `--force` does (and, like `--force`, the cache is refilled afterwards). Both lanes produce byte-identical analysis output, so this only costs wall-clock — reach for it when a CLI flag is not available, e.g. from an embedded caller |
| `OPENLORE_NO_AUTO_HEAP` | CLI | Disable [adaptive heap sizing](#analyzing-at-any-repository-size) — the CLI runs at Node's default heap (or whatever you set) with no re-exec, exactly as before this feature existed |
| `OPENLORE_HEAP_MB` | CLI | Force the analyzer's V8 old-space heap to this many MB (skips auto-detection). Equivalent to setting `--max-old-space-size` yourself, but as an env knob |
| `OPENLORE_HEAP_FRACTION` | CLI | Fraction of available memory used for the heap when sizing automatically (default `0.75`) |
| `OPENLORE_FORCE_MEMORY_TIER` | `analyze` | Force the [graceful-degradation tier](#analyzing-at-any-repository-size): `full`, `shed-overlay`, or `shed-overlay-and-deep-analysis`. Overrides the pre-flight estimate — for a memory-constrained CI job that wants reduced fidelity deterministically, or to reproduce the degraded path |

### Self-signed certificates

An internal embedding server or LLM gateway with a self-signed certificate fails with
`UNABLE_TO_VERIFY_LEAF_SIGNATURE`. There are two ways out, and they are not equivalent.

**Preferred — trust the signing CA.** Verification stays on; the certificate simply validates:

```bash
export NODE_EXTRA_CA_CERTS=/path/to/internal-ca.crt   # Windows: setx NODE_EXTRA_CA_CERTS "C:\certs\internal-ca.crt"
```

Point it at the **CA that signed** the certificate, not the server certificate itself, or the
chain will not validate. It is read once at process start, so restart the daemon/IDE after
setting it. It covers both surfaces, including the `openlore mcp` daemon and the pre-commit
decisions gate.

**Fallback — skip verification for one surface.** Only when the CA is not available. The keys
are scoped on purpose: an internal embedding server does not justify relaxing an LLM vendor's
perfectly valid certificate, so there is no global switch.

```bash
export EMBED_SKIP_SSL_VERIFY=1   # embedding requests only
export LLM_SKIP_SSL_VERIFY=1     # LLM requests only  (or pass --insecure for one command)
```

Verification is relaxed per request rather than for the process lifetime, but it is still
process-global while a request is in flight — use these only on a trusted network.

A repository's own `.openlore/config.json` can never disable verification: `llm.sslVerify:
false` and `embedding.skipSslVerify: true` are refused with a warning, because a clone must
not be able to turn off certificate checking on the machine analyzing it. Only the operator's
flags and environment can.

**Remote embeddings need both variables.** `EMBED_BASE_URL` without `EMBED_MODEL` is a no-op
that falls back to the keyword (BM25) index — openlore warns when it sees that combination.

> **The extraction cache costs disk.** `analyze` memoizes each file's extracted facts inside
> `call-graph.db`, keyed by content hash, so a later run re-parses only what changed. It is
> the largest table in the store — roughly **10 MB per 800 source files** (about +55% on the
> graph index). It is a pure cache: deleting `.openlore/analysis/` reclaims it and costs only
> time, never correctness. (`analyze --force` re-extracts everything and then *refills* the
> cache, so it reclaims nothing — it is the correctness escape, not the disk one.) The cache
> is stripped from `openlore export` bundles, which carry the graph and not this machine's
> build cache.

### Trusted bundle producers

Signed bundle import is opt-in. Each trusted signer is an inline Ed25519 public key in SPKI PEM
form; an optional label is display-only, while OpenLore derives identity from the key fingerprint.
Because this repository-controlled file defines the trust root, review changes to it like any
other security-sensitive configuration.

```json
{
  "bundle": {
    "trustedSigners": [
      { "label": "release", "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----" }
    ]
  }
}
```

> The `EMBED_*` variables configure the **remote** embedding provider only. For on-device embeddings with no endpoint or key, run `openlore embed --local` (or set `embedding.provider: "local"` in `.openlore/config.json`). Keyword (BM25) search is the first-class default and needs none of these. See [docs/semantic-search.md](semantic-search.md#retrieval-modes) for the full embedding/retrieval-mode reference.

### Repository secret redaction

OpenLore redacts credential-shaped repository content before source-carrying tool results reach an
agent. Redacted results include a count and the matched credential kinds. Persisted LLM request logs
use the same pattern set for both prompts and responses and record the redaction count per request.

The tool-output boundary is enabled by default. Repository config cannot disable it because cloned
code is not trusted to choose whether source secrets are disclosed. A trusted solo operator who
requires byte-exact tool output can opt out explicitly for one process:

```bash
OPENLORE_UNREDACT_TOOL_OUTPUT=1 openlore mcp
```

This opt-out does not disable redaction in LLM logs, errors, or telemetry.

### Analyzing at any repository size

**The promise: `openlore analyze` works to your machine's capacity, degrades gracefully and transparently beyond it, and never crashes — with no flags and no attention.** Two mechanisms deliver that, both on by default:

1. **Adaptive heap sizing.** A very large repository's call graph can outgrow Node's default V8 heap, and the old recourse was knowing to pass `--max-old-space-size` by hand. The CLI now sizes its own heap: the finite graph-building commands (`analyze`, `install`, `prove`, `import`, `run`) re-execute themselves **once** at startup with a heap set to a generous fraction (`0.75`) of the memory *available to the process* — the container/cgroup limit when there is one (walking the cgroup hierarchy for the tightest cap, so a CI or container job sizes to its own limit, not the host's, and is not OOM-killed), otherwise host RAM. It is quiet and safe: at most once (a marker prevents any loop), skipped when you already set the heap (`--max-old-space-size` / `NODE_OPTIONS`) or opted out (`OPENLORE_NO_AUTO_HEAP`), and the one-line disclosure goes to **stderr**, never stdout. The query hot paths (`orient`, `search`, …) and the long-lived daemons (`mcp`, `serve`) are **not** re-executed — the hot paths read bounded data and must not pay an extra process spawn, and a daemon must not run behind a blocking supervisor that could orphan it on a directed signal; give a daemon on a huge repo a heap the ordinary way (`--max-old-space-size` or `OPENLORE_HEAP_MB`, both honored). Turn sizing off with `OPENLORE_NO_AUTO_HEAP=1`; pin an exact size with `OPENLORE_HEAP_MB`; change the fraction with `OPENLORE_HEAP_FRACTION`.

2. **Graceful degradation, disclosed.** Before the heavy passes, the analyzer estimates the memory the graph will need from the repository's own size (file count + bytes). If even the largest sane heap will not hold full-fidelity analysis, it sheds the most expensive, least-essential work first — the **CFG/def-use overlay**, then **LLM deep-analysis breadth** — and still produces a usable index (call graph + search intact), rather than aborting with a raw out-of-memory fatal. Whatever it reduced is disclosed in `parse-health.json` (a `memoryDegradation` record) and in one CLI line, so a downstream conclusion reads reduced coverage as *reduced*, never as genuine structural absence.

**Determinism is preserved.** Heap size and buffer-versus-spill choices never change the produced artifact: two full-fidelity runs of the same repository are byte-identical regardless of how much RAM each machine had. Only the degradation ladder reduces content, and only as a function of *declared* constraints (available memory, repository size) — disclosed and reproducible, never a silent machine-dependent difference between two "full" runs.

**Embeddable API path.** The in-process API (`import { analyze } from 'openlore'`) cannot re-execute the host process, so it does **not** resize the heap — the host owns that. The degradation ladder still applies within whatever heap the host provides, so an over-capacity repository degrades gracefully there too instead of crashing. Because the pre-flight estimate is deliberately conservative (it over-estimates so degradation triggers *before* a crash), an embedding host running at Node's default heap may shed the overlay on a large-but-manageable repository. If you want full fidelity there, give the host process a real heap (`--max-old-space-size`, or `OPENLORE_HEAP_MB`), or force the tier with `OPENLORE_FORCE_MEMORY_TIER=full` when you know it fits.

**Not yet in scope:** an out-of-core (streaming) graph — a graph *larger than RAM*, persisted and never held whole. Adaptive heap plus graceful degradation cover the practical need; a genuine RAM-ceiling case at normal function density would earn its own proposal.

### Spec-store binding

An optional `specStore` block in `.openlore/config.json` binds this repository to an external **spec store** — a standalone repository that holds specs/changes — and declares the code repositories its plans are about. It is configuration only: OpenLore reads the declared relationships and never clones, writes to, syncs, or fences the store or any target. Omit the block entirely for unchanged single-repository behavior.

```json
{
  "specStore": {
    "name": "team-plans",
    "path": "../team-plans",
    "targets": ["api", "web"],
    "references": ["design-system"]
  }
}
```

| Field | Required | Meaning |
|-------|:---:|---------|
| `name` | yes | a stable, user-facing name for the store |
| `path` | yes | absolute or repo-relative path to the external spec repository |
| `targets` | yes | federation-registered names of the code repositories the store's work is *about* |
| `references` | no | federation-registered names of repositories the store draws on for *context* |

`targets` and `references` are **names**, not paths: each must match a repository registered with `openlore federation add … --name <name>` (see [Federation](federation.md)). Check the binding's health with `openlore spec-store status` ([CLI reference](cli-reference.md#spec-store-binding)); it reports per-target resolution, index freshness, reference presence, and store-path presence as findings with stable codes, and never blocks.

### Covering surfaces (change-impact certificate)

An optional `impactCertificate` block declares the **covering surfaces** the change-impact certificate assesses a diff against — semantic or governance boundaries (a client surface, a data-handling surface, a regulated interface), not directory globs. Omit it entirely and the certificate still reports blast radius, drifted specs, and tests; declaring surfaces additionally reports the paths a change *newly opens* into each. See [`openlore impact-certificate`](cli-reference.md#change-impact-certificate) and the [`change_impact_certificate` MCP tool](mcp-tools.md).

```json
{
  "impactCertificate": {
    "surfaces": [
      {
        "name": "client",
        "severity": "critical",
        "members": [
          { "symbol": "renderResponse" },
          { "file": "src/api/public.ts" }
        ]
      }
    ],
    "block": ["critical"]
  }
}
```

| Field | Required | Meaning |
|-------|:---:|---------|
| `surfaces[].name` | yes | a stable, user-facing surface name (must be unique; empty names and duplicates are dropped) |
| `surfaces[].members` | yes | the boundary's members: each is a `{ "symbol": "<name>" }` (resolved to exactly one indexed symbol — ambiguous/unknown becomes a finding, never guessed) and/or a `{ "file": "<repo-relative path>" }` (all of the file's symbols). A member may set both. |
| `surfaces[].severity` | no | `info` \| `warn` \| `critical` (default `warn`); any other value is coerced to `warn` |
| `block` | no | severities the **advisory git hook** should fail a commit on (e.g. `["critical"]`). Empty/absent = advisory-only (the default). Infrastructure failure never blocks. Now thin legacy sugar that lowers onto [`enforcement.policy`](#enforcement-policy) (`["critical"]` ≡ `{ "surface-critical": "blocking" }`); a direct policy entry wins. |

A surface is resolved against the indexed graph (plus any symbol the same diff just added). The certificate is advisory by default and decays via the code-anchored freshness lease; when an anchored symbol later moves, `openlore spec-store status` re-fires a persisted certificate as a `certificate-stale` finding.

### Enforcement policy

An optional `enforcement.policy` block is the **single source of truth** for what blocks a commit, freezes existing debt, merely advises, or is deliberately silenced. It maps a stable governance finding **code** to one enforcement class — `blocking`, `frozen`, `advisory`, or `off` — decoupling a finding's *intrinsic severity* (owned by the source that computes it) from this repository's *risk posture* (owned here). It is consumed by [`openlore enforce`](cli-reference.md#enforcement-gate), the unified gate.

```json
{
  "enforcement": {
    "policy": {
      "stale-decision-reference": "blocking",
      "surface-critical": "frozen",
      "orphans-anchored-memory": "off"
    }
  }
}
```

- **Additive and optional.** An absent or empty policy preserves today's behavior exactly — every finding stays **advisory by default**, so nothing newly blocks.
- **Brownfield ratchet.** `frozen` records the code's current finding identities in `.openlore/enforcement-baseline.jsonl`; later findings absent from that committed baseline block, and fixed identities are removed. Run `openlore enforce` outside hook mode to initialize or shrink the baseline. Review the result, then run `git add .gitignore` and `git add .openlore/config.json .openlore/enforcement-baseline.jsonl` before enabling the hook. Hooks and PR review never initialize debt from the candidate change, and PR review never shrinks the baseline.
- **Stable identity.** Baseline matching uses code + subject + a source-owned discriminator where needed. It never uses message wording or file:line, so moving a violation does not un-freeze it.
- **Reviewable progress.** A hook that ratchets the baseline keeps the commit blocked until the changed baseline is staged. Read-only PR review reports identities that would retire and directs the operator to run `openlore enforce` locally. An invalid candidate config cannot silently disable a frozen policy from the trusted base. Downgrading `frozen` to `advisory` through a valid config leaves its baseline bytes untouched; re-upgrading resumes from them.
- **Deterministic precedence.** A finding's class is a pure function of `(code, policy)`: a direct `enforcement.policy` value (`blocking`, `frozen`, `advisory`, or `off`) wins over legacy sugar, and legacy sugar wins over the source-declared default. Each code has one effective class; there is no priority ordering among explicit class values.
- **Severity is never changed.** The policy decides *enforcement class* only; the emitting source remains the sole authority on a finding's intrinsic severity.
- **`off` is visible, not invisible.** A silenced finding is still listed in the gate output (marked `off`), so a deliberate silence is auditable.
- **Legacy `block` sugar lowers onto it.** `blastRadius.block: ["orphans-anchored-decision"]` and `impactCertificate.block: ["critical"]` are thin equivalents of `enforcement.policy: { "orphans-anchored-decision": "blocking" }` and `{ "surface-critical": "blocking" }`. A direct `enforcement.policy` entry always wins over inherited legacy sugar.
- **Unknown codes are retained.** Naming a code no installed source emits yet is not an error — the entry is kept and surfaced as an informational note, so a policy may name a code before its source ships.

The governable finding codes (the **finding-code catalogue** — every code defaults to `advisory`; blocking is always opt-in):

| Code | Source | Default | Meaning |
|------|--------|---------|---------|
| `stale-decision-reference` | stale-decision-reference | advisory | A live, authoritative artifact (approved decision, non-orphaned anchored memory, or spec requirement) references a decision that has since been superseded. |
| `orphans-anchored-memory` | blast-radius | advisory | The change orphans one or more code-anchored memories. |
| `memory-anchor-lost` | memory-freshness | advisory | A recorded memory has an anchor that is lost or ambiguous (`needs-human-reselection`), so `recall` withholds it. One finding per memory, with the memory id as subject; `openlore enforce` always collects it, and `recall` also returns it in `findings`. Set to `blocking` or `frozen`, it also fails the gate when the check is incomplete: no analysis, an unreadable memory store, or an anchored file whose content differs from what the analysis recorded (a file the index has no content key for, such as one from an imported bundle, is disclosed but does not fail it). `openlore enforce` never renames a torn `notes.json` or `decisions/pending.json`; it stays in place and is reported until repaired, and a corpus-integrity code that `enforcement.policy` names as blocking fails on it. |
| `corpus-reference-unresolved` | corpus-integrity | advisory | A declared corpus edge names a target that cannot be resolved. Severity stays `error`, so `openlore doctor` still reports it as a failure. |
| `corpus-reference-ambiguous` | corpus-integrity | advisory | A declared corpus edge resolves to more than one target. Severity stays `error`, so `openlore doctor` still reports it as a failure. |
| `corpus-self-reference` | corpus-integrity | advisory | A corpus artifact declares a graph edge to itself where self-reference is invalid. Severity stays `error`, so `openlore doctor` still reports it as a failure. |
| `corpus-duplicate-identifier` | corpus-integrity | advisory | Multiple corpus artifacts declare the same identifier. Severity stays `error`, so `openlore doctor` still reports it as a failure. |
| `corpus-edge-unsupported` | corpus-integrity | advisory | A corpus artifact declares an edge kind that its artifact type does not support. Severity stays `error`, so `openlore doctor` still reports it as a failure. |
| `corpus-target-type-mismatch` | corpus-integrity | advisory | A declared corpus edge resolves to an artifact outside the edge's target range. Severity stays `error`, so `openlore doctor` still reports it as a failure. |
| `corpus-supersession-cycle` | corpus-integrity | advisory | Decision supersession edges form a cycle, so no member can be treated as authoritative. Severity stays `error`, so `openlore doctor` still reports it as a failure. |
| `declining-health` | health-map | advisory | A high-complexity function in a churned file never got simpler and ended more complex over its sampled recent commits (`rising` in `get_health_map`'s `complexityTrend`). |
| `deprecated-symbol-use` | structural-diff | advisory | A diff adds a call into a symbol marked deprecated by its language's standard marker (see `deprecationMarkers` in [language support](language-support.md)). Calls that were already there do not fire it. `structural_diff` returns these findings in `deprecatedCalls`, classified by this policy. |
| `unresolved-internal-import` | phantom-references | advisory | A diff adds a relative import whose target is not a file in this repository. A path alias the resolver cannot follow is disclosed instead. `verify_change` returns these in `findings`, classified by this policy; `openlore enforce` does not collect them. See [phantom references](phantom-references.md). |
| `unresolved-internal-symbol` | phantom-references | advisory | A diff adds a named import the target module does not export, read from the target's current content. A target that re-exports from somewhere unfollowable is disclosed instead. |
| `undeclared-dependency` | phantom-references | advisory | A diff adds an import of an external package no manifest in scope declares, and that is not the standard library. An ecosystem with no readable manifest is disclosed instead. |
| `unpinned-dependency` | phantom-references | advisory | A diff adds an import of a package its changed manifest declares but the lockfile beside it does not pin. An absent or unparseable lockfile yields no finding. |
| `generated-file-edited` | generated-file-guard | advisory | A diff edits a generated or vendored file without its source or the config entry that regenerates it, or changes a lockfile without its manifest. A newly added generated file does not fire it. `verify_change` returns these in `findings`, classified by this policy; `openlore enforce` does not collect it. See [generated files](generated-files.md). |
| `secret-added` | diff-structure | advisory | A line the diff adds matches a self-identifying credential pattern of OpenLore's secret redaction (a provider-prefixed API key, a private-key block, a signed JWT, an AWS access key id). Names file, line, and kind, never the value; test files are not scanned. `verify_change` (and so the before-stop receipt) returns it; `openlore enforce` does not collect it. |
| `cycle-introduced` | diff-structure | advisory | The diff adds a runtime import edge that closes an import cycle, so the cycle was not at the base; type-only imports close none. `verify_change` returns it; `openlore enforce` does not collect it. |
| `changed-symbol-no-asserting-test` | test-evidence | advisory | A symbol the diff changed has tests in a recognized framework, and none asserts on its output (they only call or reach it). Never raised when a related test's assertions were not recognized. `verify_change` (and so the before-stop receipt) returns it; `openlore enforce` does not collect it. |
| `test-removed` | check-weakening | advisory | A test case or test file present at the baseline (the merge-base) is gone; a case renamed with the same body does not fire it. `structural_diff` and `verify_change` return it, classified by this policy; `openlore enforce` does not collect it. See [check weakening](check-weakening.md). |
| `test-disabled` | check-weakening | advisory | A skip marker (`it.skip`, `xit`, `@pytest.mark.skip`, `t.Skip`, `@Disabled`) or a focus marker (`.only`, `fit`) was added to a test. `structural_diff` and `verify_change` return it, classified by this policy; `openlore enforce` does not collect it. See [check weakening](check-weakening.md). |
| `assertions-reduced` | check-weakening | advisory | A test has fewer assertion calls than at the baseline. `structural_diff` and `verify_change` return it, classified by this policy; `openlore enforce` does not collect it. See [check weakening](check-weakening.md). |
| `expected-value-changed` | check-weakening | advisory | A literal argument of a test's assertions changed while no production symbol the test file reaches changed. `structural_diff` and `verify_change` return it, classified by this policy; `openlore enforce` does not collect it. See [check weakening](check-weakening.md). |
| `suppression-added` | check-weakening | advisory | A suppression comment or annotation was added (`@ts-ignore`, `eslint-disable`, `# noqa`, `# type: ignore`, `//nolint`, `@SuppressWarnings`, …). `structural_diff` and `verify_change` return it, classified by this policy; `openlore enforce` does not collect it. See [check weakening](check-weakening.md). |
| `error-swallowed` | check-weakening | advisory | A new catch/except (or Go `if err != nil`) block that is empty, or only logs and returns at most a constant, around a call. `structural_diff` and `verify_change` return it, classified by this policy; `openlore enforce` does not collect it. See [check weakening](check-weakening.md). |
| `check-config-relaxed` | check-weakening | advisory | A test-runner, coverage, lint, or CI config was relaxed (exclude added, rule off, threshold lowered or removed, `continue-on-error` or `if: false` added, test step removed or changed, config deleted), or `.openlore/config.json` lowered the enforcement class of a check-weakening code. `structural_diff` and `verify_change` return it, classified by this policy; `openlore enforce` does not collect it. See [check weakening](check-weakening.md). |
| `orphans-anchored-decision` | blast-radius | advisory | The change orphans one or more anchored architectural decisions. |
| `unowned-critical-path` | blast-radius | advisory | A diff changes a symbol labeled `hub` or `chokepoint` in a file that no rule of the repository's `CODEOWNERS` file matches. GitHub format only: a GitLab file with sections or a Bitbucket file is reported as an unsupported format. Ownership is read from the file and is never inferred from authorship. Never raised when there is no `CODEOWNERS` file, when the file could not be read, or when the owner of the symbol's file could not be resolved with certainty. `blast_radius` returns it in `ownership.findings`, and `verify_change` (and so the before-stop hook) in `findings`, both classified by this policy; `openlore enforce` does not collect it. See [`blast_radius` ownership](mcp-tools.md#declared-owners-ownership). |
| `surface-info` | impact-certificate | advisory | The change opens a new path into a declared covering surface marked `info`. |
| `surface-warn` | impact-certificate | advisory | The change opens a new path into a declared covering surface marked `warn`. |
| `surface-critical` | impact-certificate | advisory | The change opens a new path into a declared covering surface marked `critical`. |
| `parallel-work-conflict` | plan-parallel-work | advisory | Two tasks proposed for concurrent work have a write-write (WAW) conflict; `plan_parallel_work` schedules them into different waves. |
| `parallel-work-cycle` | plan-parallel-work | advisory | A set of proposed tasks forms an unorderable read-after-write cycle; `plan_parallel_work` schedules the members mutually exclusive and the circular dependency should be resolved. |
| `cross-actor-conflict` | interference-map | advisory | Two in-flight changes (branches/PRs/agent tasks, within or across a federation) have a write-write (WAW) conflict on a shared symbol; `map_in_flight_conflicts` reports them as must-not-land-concurrently. A CI check can name this code to warn when a new PR collides with an open one. |
| `duplicate-intent` | declare-footprint | advisory | Two live agents on the peer board intend to create the same symbol name or file. |
| `export-removed` | public-surface | advisory | An exported symbol was removed from the public surface. |
| `export-renamed` | public-surface | advisory | An exported symbol was renamed; consumers binding the old name break. |
| `export-visibility-reduced` | public-surface | advisory | An exported symbol is still defined but no longer exported. |
| `param-removed` | public-surface | advisory | A parameter was removed from an exported signature. |
| `param-required-added` | public-surface | advisory | A required parameter was added to an exported signature. |
| `param-became-required` | public-surface | advisory | An optional parameter of an exported signature became required. |
| `param-type-narrowed` | public-surface | advisory | A parameter type of an exported signature was narrowed. |
| `param-kind-narrowed` | public-surface | advisory | A Python parameter changed kind so that a caller spelling it admitted no longer works. |
| `return-type-narrowed` | public-surface | advisory | The return type of a declaration an implementer must match — a member of an `interface` or of an `abstract` class — was narrowed. A member of a CONCRETE class is not one: no implementer must match it, so narrowing its return reports `signature-unprovable` instead, since an overriding subclass may still break. |
| `return-type-widened` | public-surface | advisory | The return type of an exported signature was widened, so a caller may receive a value its own type does not hold. |
| `async-changed` | public-surface | advisory | An exported signature gained or lost `async`, changing whether its result must be awaited. |
| `type-param-narrowed` | public-surface | advisory | A type-parameter list of an exported signature no longer admits every type argument it did. |
| `signature-unprovable` | public-surface | advisory | An exported signature changed and its compatibility cannot be proven from the available types; emitted at severity `warning`, never breaking-classed. |
| `contract-breaking` | service-contract | advisory | An API schema element changed in a way existing clients may not handle (a breaking or dangerous rule of `certify_service_contract`). |
| `contract-declared-unimplemented` | service-contract | advisory | An API operation is declared in a specification but no indexed route handler serves it. |
| `contract-implemented-undeclared` | service-contract | advisory | A route handler serves a path under one the specification covers, but the specification does not declare it. |

> **Note on the surface codes.** The change-impact certificate's *own* `--json` finding codes are `surface-newly-reached` / `surface-critical` (see [mcp-tools.md](mcp-tools.md)); the enforcement gate governs the **per-severity** codes `surface-info` / `surface-warn` / `surface-critical` (one per declared surface severity). To block a surface via `enforcement.policy`, name the per-severity code (e.g. `"surface-critical": "blocking"`), not `surface-newly-reached` — an unrecognized code is retained but governs nothing.

> **Note on the public-surface codes.** The nine `public-surface` codes are the finding-bearing rule codes of `certify_public_surface` (one finding per rule per changed export, in its `findings[]`): the eight breaking-classed codes at severity `error`, and `signature-unprovable` at severity `warning`. Like the parallel-work codes, they are emitted only by that tool, which needs a base ref; `openlore enforce` does not run it. `export-added` is a rule code on the verdict but not a finding.

> **Note on the parallel-work / cross-actor codes.** `parallel-work-conflict` / `parallel-work-cycle` (from `plan_parallel_work`) and `cross-actor-conflict` (from `map_in_flight_conflicts`) are emitted **only** by those MCP tools, which `openlore enforce` never runs (the gate is diff-based; these tools need a caller-supplied task list or live git/PR state). Naming them in `enforcement.policy` lets the **caller that invokes the tool** classify its `findings[]` with `resolveEnforcementClass` and block in its own CI — e.g. a CI check that warns when a new PR's footprint collides with an open one; the bundled commit gate never produces or blocks on them.

### Agent-loop hooks

`openlore install` wires the agent-loop moments in a repository's Claude Code settings (see
[install](install.md#agent-loop-hooks)). Each is on unless turned off here:

```json
{ "hooks": { "prompt-submitted": true, "before-edit": true, "after-tools": true, "before-stop": false } }
```

A moment that is off does nothing and prints nothing. A moment that fails (a check throws, its time
limit passes, the store or index is unreadable) also prints nothing.

Each finding from `before-edit`, `after-tools` and `before-stop` carries its proof and one action:
`fix`, `decide`, or `raise` (see [install](install.md#agent-loop-hooks)). `hooks.before-stop: false`
turns off the receipt, its certificate, and the hand-back together.

A changed export or signature gets one action, the first that applies: `fix` when a known use is
incompatible with the new declaration (its argument count checked against the new arity, from the
working tree, with the same rule as `edit-arity-mismatch`); `raise` when every known use fits but
the symbol's nearest manifest marks a published package (npm without `"private": true`, Python with
a `[project]` table or `setup.py`, Rust without `publish = false`, any Go module; undecidable counts
as published); `decide` when a use cannot be checked — spread arguments, a changed parameter or
return type, or a use with no call OpenLore can attribute. When every known use fits and the symbol
is not published, the finding stays on your line and is not handed back.

| Key | Moment |
|-----|--------|
| `prompt-submitted` | when a prompt is submitted (`openlore orient --inject`): the task-scoped briefing. `contextInjection.mode: "off"` also turns it off |
| `before-edit` | before an edit tool runs: generated, vendored, or lockfile target; unresolved references in the pending text |
| `after-tools` | after an edit: session-ledger record and facts, check weakening, phantom references, peer changes to declared or served symbols |
| `before-stop` | before the agent stops: the `verify_change` receipt and the change-impact certificate when surfaces are declared; open findings new since the last stop are handed back to the agent once (a `block` reason, never on a stop it already held); also blocks on policy-blocking findings. A stop whose session changed nothing, with nothing open, prints nothing and does not open the index. A finding on a file the tree already held dirty when the session started, and that has not moved since, is not reported as the agent's work — but only for the checks whose finding is caused by that file's own content (a secret, a hand-edited generated file, a relaxed check, a changed declaration or surface); a finding a change elsewhere can cause, such as a phantom reference to a module this session deleted, is always reported (see [the session ledger](session-ledger.md#hook-runs-and-finding-outcomes)); every other finding is, including one on a file the session never opened, because a change propagates. Notices with no action go to `openlore status`, not the stop line |
| `after-compact` | after the conversation is compacted: the handoff briefing of the in-flight change |
| `before-subagent` | before an `Agent`/`Task` call: queues the sub-agent's task (prints nothing) |
| `subagent-start` | when a sub-agent starts: its task-scoped briefing and the live peers on the board |

### Task-scoped context injection

An optional `contextInjection` block controls the per-task orientation that `openlore install` wires as a Claude Code `UserPromptSubmit` hook (`openlore orient --inject`). It runs `orient` against your submitted prompt and places a bounded, ignorable orientation block in context *before the agent's first turn*, so the common task begins already oriented without a manual `orient` call — amortizing the per-task round-trip the [Value Scorecard](AGENT-BENCHMARKS.md) attributes the small/familiar loss case to. Omit the block entirely for the defaults below (injection enabled). See [`openlore install`](install.md#task-scoped-context-injection).

```json
{
  "contextInjection": {
    "mode": "task-scoped",
    "tokenBudget": 600
  }
}
```

| Field | Default | Meaning |
|-------|:---:|---------|
| `mode` | `task-scoped` | `task-scoped` enables injection; `off` makes `orient --inject` a no-op (exit 0). Disabling does **not** affect the MCP server or the `SessionStart` primer. |
| `tokenBudget` | `600` | Hard cap on the injected block, in estimated tokens, with a 68-token minimum for the mandatory framed task and stale-index disclosure. Lower positive values are clamped to `68`; lower-priority detail (functions → files → call neighbours → specs → tools) is dropped to stay within budget. |
| `relevanceMinMatches`, `relevanceMinFanIn`, `relevanceMinScore` | — | Accepted for compatibility; no longer used. The prompt hook briefs only code the prompt names exactly (see [install](install.md#task-scoped-context-injection)). |

The gate is deterministic and never learned: a prompt is briefed only when it names code that
resolves exactly in the index, and the block shows only that code. Every other prompt is silent;
the first silent prompt of a session gets one line explaining this. Injection is fail-open: a
failure prints nothing and exits 0. Set `OPENLORE_INJECT_DEBUG=1` to write the verdict and the
withhold reason to stderr; stdout remains injection-only.
