# OpenLore roadmap

> Governing decision: [ADR-0038](openspec/decisions/adr-0038-make-openlore-as-trusted-as-grep-push-exact-eviden.md)
> (supersedes ADR-0036). Normative behavior lives in `openspec/specs/`. Each item below is an open
> change in `openspec/changes/` until it ships and is archived.

## Direction

**Goal: agents trust OpenLore the way they trust grep, and understand the codebase constantly as
they work.**

- **Exact or silent.** Every fact OpenLore pushes is exact, or says "not assessed" and why. A fact
  kind found wrong is fixed or removed before a new kind ships.
- **Pushed while the agent works.** Evidence arrives at five moments: a prompt is submitted, the
  first touch of a file, before an edit, after an edit, and before stop. Standing instructions stay
  a few lines. Nothing is said unless it is new and real.
- **Code and contracts first.** The call graph, tests, exports, routes, schemas, and config that
  code depends on. Written intent (specs, ADRs) is used when the repository has it; none is required.
- **The agent settles governance.** Each finding carries proof and one action: fix it, or record a
  decision with the proof. New findings are handed back to the agent once at stop. The agent raises
  to a human only when the evidence warrants it: a breaking change to a contract used outside the
  repository, overriding an accepted decision, an added secret, or a finding it cannot settle.
- **Simple and local.** No new MCP tools, integrations, services, or network calls. No LLM in the
  hot path. No renames or aliases. npm CLI, MCP server, Pi, and the Claude Code plugin stay supported.
- **Proof from daily use.** `openlore status` shows which pushed lines the agent acts on. A kind
  it never uses is cut.

Shipped work is in `CHANGELOG.md` and `openspec/changes/archive/`.

## Fix first (trust bar, ADR-0038 item 1)

Found by a local evaluation of 3.9.0 (2026-11-30), then reviewed against the code. Build in this
order, before any new fact kind. Each proposal holds its evidence, and each `tasks.md` its pass bar.
A wrong fact found later goes here, ordered by harm to an agent that trusts the answer.

| # | Change | What it fixes for the agent | Needs |
|---|--------|-----------------------------|-------|
| 1 | `fix-unproven-absence-verdicts` (shipped; [archived](openspec/changes/archive/2026-12-04-fix-unproven-absence-verdicts)) | "Dead", "safe to change", "no caller" and "complete" are no longer stated when a use exists | — |
| 2 | [`gate-releases-on-agent-outcomes`](openspec/changes/gate-releases-on-agent-outcomes) group 1 (built; group 2 harness built, no paid run yet; group 3 open) | CI fails on a false "dead" or "safe" answer, a missed break, or lower recall (`npm run check:accuracy`) | Owner decision 1 (ADR-0043) |
| 3 | `record-every-call-site` (shipped; [archived](openspec/changes/archive/2026-12-04-record-every-call-site)) | Module-level calls, and Python `_private` and dunder functions, are in the graph | — |
| 4 | `parse-clients-and-types-from-syntax` (shipped; [archived](openspec/changes/archive/2026-12-08-parse-clients-and-types-from-syntax)) | A contract break names its real client; a wider return type is no longer called safe | 1, 2 |
| 5 | `make-stop-quiet-and-fast` (shipped; [archived](openspec/changes/archive/2026-12-05-make-stop-quiet-and-fast)) | Stop is quick, and hands back only an exact, open break | — |
| 6 | `index-committed-build-sources` (shipped; [archived](openspec/changes/archive/2026-12-06-index-committed-build-sources)) | Tracked source under `build/`, `android/` and similar folders is found; a skipped file is named | — |
| 7 | [`serve-every-client-from-one-core`](openspec/changes/serve-every-client-from-one-core) (groups 2 and 3 and tasks 4.1, 4.2 and 5.1 built; group 1 and tasks 4.3, 5.2 open) | Any MCP client gets the same answers, with the action and proof of each `verify_change` finding; Claude Code and Codex get facts through thin hooks, and a Codex patch is checked before it is written. `openlore doctor` says which installed hooks were seen to run, and a generated table lists each client and moment as `live`, `replayed` or `not supported`. No live run is saved yet, so no moment is listed as supported | 1, 5; task 5.2 waits for gate group 2 |
| 8 | `bound-orient-git-work` (shipped; [archived](openspec/changes/archive/2026-12-06-bound-orient-git-work)) | `orient` no longer starts hundreds of git processes | — |

After these:

| Change | What it does for the agent | Needs |
|--------|----------------------------|-------|
| [`gate-releases-on-agent-outcomes`](openspec/changes/gate-releases-on-agent-outcomes) groups 2-3 (group 2 harness built: `npm run bench:agent -- --suite edits --dry-run`; the paid runs and the release rule wait for the owner) | A value claim needs isolated, paired agent runs | Owner decision 1 |
| [`add-shell-caller-lookup`](openspec/changes/add-shell-caller-lookup) | A short caller list in any shell; built only if its entry rule passes, else deleted | 1, 3, 6, gate group 2, owner decision 3 |

**Clients.** MCP and the shell are the base for any client. Claude Code and Codex get hooks. A Codex
moment is `replayed`, not supported, until a real session proves it. Early tool loading was tested
and put on hold (cost +22%, limit +10%). OpenCode has no work planned; it can use MCP.

**Owner decisions.**

1. Decided 2026-12-13 (ADR-0043): `gate-releases-on-agent-outcomes` group 1 partly restores the
   cut calibration CI job (row below), refining ADR-0038 item 6, "proof from daily use". Daily use
   still decides value; the CI check is a floor for correctness.
2. ADR-0039 keeps `verify_change` out of the default tools. The options are in the
   [design](openspec/changes/serve-every-client-from-one-core/design.md); the recommendation is to
   keep ADR-0039 for now.
3. `add-shell-caller-lookup` adds a CLI option. New CLI surfaces are in "Not doing", so it is built
   only if its entry rule passes and the owner approves.

## Next release (in this order)

| # | Change | What it does for the agent | Needs |
|---|--------|----------------------------|-------|
| 1 | `adopt-agent-context-interop` (shipped; [archived](openspec/changes/archive/2026-11-27-adopt-agent-context-interop)) | A 9-line digest once per session, and five short plugin skills | — |
| 2 | `trim-standing-agent-instructions` (shipped; [archived](openspec/changes/archive/2026-11-27-trim-standing-agent-instructions)) | Standing instructions are a few lines; tool descriptions are 800 characters or fewer; the full-digest `@`-import goes | — |
| 3 | `add-incremental-early-cutoff` (shipped; [archived](openspec/changes/archive/2026-11-28-add-incremental-early-cutoff)) | A comment or format edit no longer marks answers stale, so "stale" can be trusted | — |
| 4 | `add-pushed-evidence-yield` (shipped; [archived](openspec/changes/archive/2026-11-28-add-pushed-evidence-yield)) | We see which pushed lines the agent uses, so dead weight is cut | — |
| 5 | `add-first-touch-file-briefing` (shipped; [archived](openspec/changes/archive/2026-11-28-add-first-touch-file-briefing)) | The first read of a file shows its callers elsewhere, its decisions, and its contracts; its first edit shows its tests | — |
| 6 | `add-session-catch-up-briefing` (shipped; [archived](openspec/changes/archive/2026-11-28-add-session-catch-up-briefing)) | A new session starts with what changed since the last one, only when it matters | — |
| 7 | `add-verification-feedback-loop` (shipped; [archived](openspec/changes/archive/2026-11-28-add-verification-feedback-loop)) | New breaks are handed back to the agent at stop, once, with proof; breaking exports, contract breaks, still-set env keys, new architecture violations, added credentials, and new import cycles join the receipt | — |
| 8 | `add-log-anchor-conclusions` (shipped; [archived](openspec/changes/archive/2026-11-28-add-log-anchor-conclusions)) | A failed command's error points at the line that emitted it | — |
| 9 | [`ship-claude-code-plugin`](openspec/changes/ship-claude-code-plugin) (finish) | One install, no setup: a week of daily use on three OS, the `doctor` double-wiring check, the directory submission | — |

## After that

| Change | What it does for the agent |
|--------|----------------------------|
| `curate-product-surface` (shipped; [archived](openspec/changes/archive/2026-12-14-curate-product-surface)) | No stale skill is offered to the agent; fewer docs and a short README for people |
| `spec-framework-neutrality` (shipped; [archived](openspec/changes/archive/2026-12-15-spec-framework-neutrality); [what is read](docs/spec-sources.md)) | OpenLore reads OpenSpec, Spec Kit, BMAD, ADR folders, Markdown requirements and test titles, and needs none; drift, mapping, coverage and `doctor` say `not assessed: source has no code anchors` for a source that has none; no text says to run `openlore generate` |

## Later

| Change | What it does for the agent |
|--------|----------------------------|
| `add-ffi-boundary-edges` (shipped; [archived](openspec/changes/archive/2026-11-29-add-ffi-boundary-edges)) | A function called from another language is no longer reported dead or safe to change |
| `add-call-site-usage-profile` (shipped; [archived](openspec/changes/archive/2026-12-14-add-call-site-usage-profile)) | It copies the call shape the repository already uses, and sees which callers a signature change breaks |
| `add-datastore-access-graph` (shipped; [archived](openspec/changes/archive/2026-12-14-add-datastore-access-graph)) | Before it drops or narrows a column, it sees the code and tests that still use it |
| `add-behavior-neutral-change-verdict` (shipped; [archived](openspec/changes/archive/2026-12-14-add-behavior-neutral-change-verdict)) | It can say which changed symbols changed only in comments and layout, with proof |
| `add-codeowners-ownership-evidence` (shipped; [archived](openspec/changes/archive/2026-12-14-add-codeowners-ownership-evidence)) | When it must raise to a human, it names the right one |

Ideas without a folder, each carried by a shipped surface:

- **`intent-check-at-stop`**: before stop, check the change against the requirements, asserting
  tests, and decisions it touches. Carried by `verify_change` and test evidence (#799).
- **`proven-fact-memory`**: keep a durable fact because a session proved it (a failing test and the
  change that fixed it, a recorded decision, a reverted change), and retire it when later sessions
  do not use it. Builds on `remember`/`recall` and the session ledger.

## Not doing

Cut work is deleted, not archived: in OpenSpec, archived means shipped. Restore a change with
`git show <restore SHA>:openspec/changes/<name>/proposal.md`; restore a cut task from the same
path's `tasks.md`.

| Name | Reason | Restore SHA |
|------|--------|-------------|
| `add-build-graph-ingest` | New integration (Nx, Turborepo, Bazel exports); its zero-config manifest tier goes with it | `0dd75dbef` |
| `add-coverage-map-test-selection` | New integration (coverage artifacts); `select_tests` already works from the graph | `0dd75dbef` |
| `add-dependency-impact-analysis` | New tool; its convenience path fetches packages from a registry | `0dd75dbef` |
| `add-lsp-evidence-tier` | New integration (a language-server sidecar) | `0dd75dbef` |
| `add-scip-index-interchange` | New integration (a `--scip` mode on `openlore import`) | `0dd75dbef` |
| `add-store-origin-provenance` | Serves the commit gate and operator policy, not evidence about the change in hand | `0dd75dbef` |
| `add-team-memory-promotion` | A workflow for humans to manage, not evidence for the agent | `0dd75dbef` |
| `add-vuln-reachability-triage` | New tool that needs caller-supplied advisory data | `0dd75dbef` |
| `add-data-flow-conclusions` | New tool and a new analysis engine; too large for the value | `0dd75dbef` |
| `add-structural-search-tool` | New tool; agents already have grep and ast-grep | `0dd75dbef` |
| `add-flag-impact-analysis` | New tool for a narrow case | `0dd75dbef` |
| `add-knowledge-map-and-coupling-upgrades` | Mostly facts about people (bus factor); its coupling noise guards go with it | `0dd75dbef` |
| `add-ownership-tagged-conclusions` | Lease tokens (#644) already give exact staleness of what `orient` and `recall` served; the rest is plumbing | `0dd75dbef` |
| `add-migration-impact-certificate` | Merged into `add-datastore-access-graph`; its lock-hazard rule table is dropped | `0dd75dbef` |
| `add-shared-state-hazard-conclusions` | Merged into `add-effect-purity-inference`; Go support and the reader census are dropped | `0dd75dbef` |
| `add-symbol-provenance-conclusions` | Merged into `add-refactoring-aware-churn`; the separate tool is dropped | `0dd75dbef` |
| `add-callgraph-soundness-calibration` tasks: CI job; execution-witnessed recall harness, results doc, its checks | Benchmark track; proof comes from daily use. **Partly restored** by ADR-0043: `gate-releases-on-agent-outcomes` group 1 is a small CI accuracy check. The execution-witnessed harness stays cut | `0dd75dbef` |
| `add-change-provenance-certificate` tasks: CLI; public-surface field; addendum fold-ins; in-toto check against an external validator | New surface; the MCP tool stays as shipped | `0dd75dbef` |
| `add-merge-semantic-certificate` tasks: retained edges; diff-union build scoping; CLI | New surface or low value for the agent loop | `0dd75dbef` |
| `add-fleet-coordination-arc` tasks: `carried` state and invalidating commit; live arc execution; CLI; lease test for both | No tool records a verdict yet, so these add surface with no user | `0dd75dbef` |
| `add-verification-feedback-loop` tasks: `openlore verify-change` CLI; pre-commit gate; their tests | New surfaces; the MCP tool and the before-stop hook already deliver the receipt | `0dd75dbef` |
| `add-verification-feedback-loop` task 3.3: the speculative `patch` input | Every composed check reads the working tree and git, so grading a patch in memory needs a second read path through each check and the Pass-1 build; a temporary copy on disk breaks "never writes to disk" | `0c893811a` |
| `spec-framework-neutrality` task: Kiro adapter | The owner named OpenSpec, Spec Kit and BMAD; add Kiro when a user asks | `63001d670` |
| `add-effect-purity-inference` | A new analysis engine (effects, shared state across `await`); too large and too imprecise to meet the trust bar (ADR-0038) | `e6d63d915` |
| `add-pushed-evidence-yield` task: record `subagent-start` lines | Claude Code does not document that a sub-agent's tool calls carry the parent's `session_id`, so their use cannot be matched exactly | `75261e58f` |
| `add-pushed-evidence-yield` task 4.1: a week of yield, cut or fix the named kinds | Needs a week of daily use after this ships; moved to `add-first-touch-file-briefing` task 3.2 | `75261e58f` |
| `add-first-touch-file-briefing` line 5: commits that changed the file since the previous session | `add-session-catch-up-briefing` now records the previous session's head (`last-session.json`); the line is not in that change's tasks and is still unbuilt | `4f7aae752` |
| `add-first-touch-file-briefing` task 3.2: a week of yield, cut or fix the named kinds | Needs a week of daily use after this ships; read `openlore status` then, and cut or fix each cut candidate it names | `4f7aae752` |
| `add-resource-lifecycle-conclusions` | Path-sensitive bug finding that linters already cover; hard to make exact | `e6d63d915` |
| `add-assumption-anchored-resolutions` | Mixes agent-written assumptions into deterministic answers, which weakens the trust bar | `e6d63d915` |
| `add-refactoring-aware-churn` | Agents already have `git log --follow`; small gain for the cost | `e6d63d915` |
| `add-doc-claim-certification` | Narrow (README lines); not code or contract context | `e6d63d915` |
| `add-invalidation-receipts` | Memory is an opt-in preset; a stale verdict already says not to trust the memory | `e6d63d915` |
| `adopt-spec-link-status-vocabulary` | Refines spec vocabulary, not code or contract context; `verify_change` test evidence (#799) covers the agent case | `e6d63d915` |
| `add-openspec-proposal-orientation` | Prompt-phrase heuristics for plan writing; not deterministic code context | `e6d63d915` |
| `add-iac-deploy-binding-commands` | Narrow; the shipped deploy binding (#645) covers the common case | `e6d63d915` |
| `add-agent-loop-hooks-task-created` | Waits on a harness event that is not documented; restore when it exists | `e6d63d915` |
| `adopt-mcp-tasks-and-cache-hints` | Waits on an MCP protocol revision; restore when it is final | `e6d63d915` |
| `add-agentic-configuration-assistant` tasks: 7.10 notification precision on a quiet-control corpus; 8.1 every acceptance fixture on all OS | The assistant shipped (#720) and is archived; these are measurement tasks with no agent-facing change | `e6d63d915` |

## Research notes (removed)

Reports that sat in `openspec/changes/` but were not changes. Restore with
`git show 0dd75dbef:openspec/changes/<file>`.

| Files | Restore SHA |
|-------|-------------|
| `README.md`, `STATUS.md` (this file replaces them) | `0dd75dbef` |
| `DOGFOOD-call-resolution-recall.md`, `DOGFOOD-change-impact-certificate.md`, `DOGFOOD-v2.0.19.md`, `DOGFOOD-v2.1.1-tool-count-drift.md`, `DOGFOOD-widen-js.md` | `0dd75dbef` |
| `RELEASE-v2.1.0.md`, `RELEASE-v2.1.1.md`, `RELEASE-v2.1.2.md`, `RELEASE-v2.1.4.md`, `RELEASE-v2.1.5.md` | `0dd75dbef` |
| `E2E-AUDIT-2026-07.md`, `E2E-FIRSTRUN-2026-07-27.md`, `KNOWN-LIMITATIONS-2026-07.md`, `FEATURE-UPDATES.md`, `HARDEN-DISTRIBUTION-AND-SUBSTRATE.md` | `0dd75dbef` |
| `BACKGROUND-SUBSTRATE-2026-10.md`, `COMPETITIVE-SUBSTRATE-2026-07.md`, `CONTRACT-GRAPH-AND-AGENT-LOOP-2026-10.md`, `ECOSYSTEM-RESEARCH-2026-07-27.md`, `FIELD-RESEARCH-2026-07.md`, `GOVERNANCE-SUBSTRATE-2026-07-31.md`, `SUBSTRATE-WHITESPACE-2026-07-27.md`, `STRUCTURAL-CONTEXT-PATTERNS.md` | `0dd75dbef` |
| `KOTLIN-TOTAL-SUPPORT-2026-10.md`, `PARALLEL-WORK-COORDINATION.md`, `SPEC-STORE-INTEGRATION.md` | `0dd75dbef` |

## Notes for the owner

| Question | Decision | Where |
|---|---|---|
| Accuracy in CI (2026-12-13) | A CI check against the compiler, Python's `ast` and a 28-edit replay; its baseline only goes up | ADR-0043; `gate-releases-on-agent-outcomes` group 1 |
| Direction (2026-11-27) | Trusted like grep: exact or silent, pushed while the agent works, the agent settles governance, a human only when warranted | ADR-0038 |
| A fifth moment (2026-11-27) | The first touch of a file is a moment (`after-read`) | ADR-0038; `add-first-touch-file-briefing` |
| Plugin tool set | `verify_change` stays out of `substrate`; `plugin` is `substrate`'s evidence tools plus `verify_change`, with no spec-generation tool | ADR-0039 (supersedes ADR-0037) |
| Spec frameworks | Detect OpenSpec, Spec Kit and BMAD; require none | `spec-framework-neutrality` |
| No specs found | Spec numbers are `null` with reason `no-spec-source` and a `no spec source found` note, never 0 | `spec-framework-neutrality` design 3 |
| Index-building message | Progress in the status line and `openlore status`; nothing in the agent's context | `hook-reliability` (shipped) |
| Spec skills in the plugin | No; the plugin ships evidence skills only | `curate-product-surface` |

- `honour-npmrc-in-update-check` is archived as shipped. One task is manual: check the update
  notifier against a private registry (Nexus) on a machine set up for one.
- ADR-0038 and ADR-0039 were written by hand from decisions 35c3f807 and f7faf32c (approved in this
  checkout's local store, not synced). A `decisions --sync` here would also write a duplicate of
  ADR-0035 (decision 225084d7 was never marked synced in this store) and would add ADR-0039 to the
  analyzer and drift specs. Check with `--dry-run` before syncing.
