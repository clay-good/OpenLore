# MCP Handlers Specification

> Behavioural requirements for specific MCP tool handlers (`src/core/services/mcp-handlers/*`)
> beyond the cross-cutting tool-quality rules in `mcp-quality`. Tool output classification and the
> conclusion-over-graph contract live in `mcp-quality`; this domain captures handler-specific
> navigation semantics.

## Purpose

Behavioural requirements for the individual MCP tool handlers (`src/core/services/mcp-handlers/*`)
— the per-tool navigation, memory, and governance semantics that sit beyond the cross-cutting
tool-surface rules owned by the `mcp-quality` domain.

## Requirements

### Requirement: CoarseToFineMapNavigation

The system SHALL expose a two-tier map of the call graph: a region tier where each community is a
single super-node with aggregated inter-region super-edges, and a function tier reached by drilling
into one region. The region tier SHALL be derivable without reading any function body, and drilling
in SHALL reuse the existing community-membership view. The region tier SHALL ship in the default
`substrate` surface and in the `navigation` preset; it SHALL NOT be in the `minimal` preset.

#### Scenario: Region view returns super-nodes and super-edges only

- **GIVEN** an analyzed repository with multiple communities
- **WHEN** `get_map` is called without a community id
- **THEN** the response contains one super-node per community (label, member count, top files, top
  landmark) and super-edges weighted by inter-region call count, and contains no individual function
  bodies

#### Scenario: Drilling into a region returns its functions

- **GIVEN** a community id from the region view
- **WHEN** `get_map` is called with that id
- **THEN** the response is the function-granularity view of that community, equivalent to
  `get_cluster`

#### Scenario: Large maps disclose truncation

- **GIVEN** a repository with more communities than the region-view bound
- **WHEN** the region view is produced
- **THEN** it returns the top regions by size, sets a `truncated` flag, and reports how many regions
  were omitted (no silent capping)

### Requirement: GoalConditionedLandmarkPathfinding

The system SHALL provide a `find_path` tool that accepts `from` and `to` endpoints expressed as exact
names or as selectors (`landmark:<id>`, `role:entrypoint|hub|sink`, `file:<path>`), resolves them to
concrete functions, and returns the single cheapest call path between them with a bounded set of
alternates and a stated reason. Path cost SHALL use call-distance when available and hop-count
otherwise. The tool SHALL ship in the default `substrate` surface and in the `navigation` preset; it
SHALL NOT be in the `minimal` preset.

Each `role` selector SHALL resolve through an existing deterministic classifier and SHALL NOT
introduce a new threshold: `entrypoint` = the graph's entry points; `hub` = the existing critical-hub
set; `sink` = a call-graph leaf that is actually called, defined as **zero outgoing internal call
edges AND fan-in ≥ 1** (parameter-free — no "high fan-in" or "leaf-ish" cutoff).

#### Scenario: Role-based endpoints resolve and route

- **GIVEN** a request for `from = role:entrypoint`, `to = file:src/db/writer.ts`
- **WHEN** `find_path` is invoked
- **THEN** each endpoint resolves to concrete functions and the response returns the cheapest path
  from a resolved entry point to a function in that file, with `resolvedFrom`/`resolvedTo` shown

#### Scenario: Sink selector is parameter-free

- **GIVEN** a function with zero outgoing internal call edges and at least one caller, and another
  leaf function with no callers
- **WHEN** `to = role:sink` is resolved
- **THEN** the first function resolves as a sink and the uncalled leaf does not, using only the
  existing leaf classifier and fan-in ≥ 1 — with no tunable threshold

#### Scenario: Cheapest path reflects edge cost

- **GIVEN** a short weakly-resolved path and a longer strongly-resolved path between two endpoints
- **WHEN** `find_path` runs with call-distance enabled
- **THEN** it selects the strongly-resolved path and reports its distance and hops; with call-distance
  disabled it selects the fewest-hops path

#### Scenario: No path is an explicit answer

- **GIVEN** two endpoints with no call path within the depth/distance budget
- **WHEN** `find_path` is invoked
- **THEN** it returns a structured "no path within budget" result stating how far the search reached,
  not an empty list

#### Scenario: Response is conclusion-shaped

- **GIVEN** any successful `find_path` invocation
- **WHEN** the response is produced
- **THEN** it contains the chosen path chain plus at most a bounded number of alternates, and no
  unbounded node-and-edge dump

### Requirement: BuildTheMcpLivedataTestHarnessAsAnIntegrationonlyBehaviorneutralVerificationLayer

The system SHALL verify every registered MCP tool against real codebases via a live-data integration harness, with a static coverage gate ensuring all tools have driver entries even when offline.

#### Scenario: Every tool has a live-data driver entry

- **WHEN** the live-data integration harness coverage gate runs
- **THEN** every registered MCP tool has a driver entry, even when the live harness itself is offline

### Requirement: ComputeCfgdefuseOverlayInsideLivetreeExtractorsExtendReturnContractToNodesRawedgesCfg

This domain SHALL conform to the canonical statement of decision `c8f2b9bf`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `c8f2b9bf` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: AnchorPersistedMemoryToCallgraphSymbolsWithDeterministicFreshness

The system SHALL anchor persisted memories to call-graph symbols and compute deterministic fresh/drifted/orphaned verdicts on recall without LLM inference.

> Decision recorded: 34b178df
> Date: 2026-06-16

#### Scenario: Recall verdicts are deterministic

- **GIVEN** a memory anchored to a call-graph symbol
- **WHEN** it is recalled
- **THEN** its fresh/drifted/orphaned verdict is computed deterministically with no LLM inference

### Requirement: CodeanchoredMemoryStoreIsSeparateFromTheDecisionStore

The system SHALL persist agent memories in a dedicated store (.openlore/memory/notes.json) separate from the decision store, and SHALL surface both memory kinds through the recall tool with per-anchor freshness verdicts.

#### Scenario: Memories and decisions live in separate stores

- **WHEN** an agent memory is persisted
- **THEN** it is written to `.openlore/memory/notes.json`, not the decision store, and recall surfaces both kinds with per-anchor freshness verdicts

### Requirement: OrphanedMemoriesAreNeverServedAsAuthoritativeContext

The recall tool SHALL partition returned memories into authoritative and needsReanchoring sets, and SHALL never include orphaned memories in the authoritative set.

#### Scenario: An orphaned memory is partitioned out

- **GIVEN** a memory whose anchor no longer resolves
- **WHEN** recall returns it
- **THEN** it appears in needsReanchoring, never in the authoritative set

### Requirement: AuthoritativeRecallInvariant

The system SHALL guarantee, as a single named and test-enforced invariant, that **no
memory whose freshness verdict is `drifted` or `orphaned` ever appears in an authoritative
recall path unlabeled**. The authoritative recall paths are the `recall` tool and the
memory (decision) section of `orient`. An `orphaned` memory SHALL be fully withheld from
the authoritative set (surfaced only under `needsReanchoring` / `staleDecisions`); a
`drifted` memory MAY remain in the authoritative set only when it carries an explicit
`verify` label. This invariant is the operational definition of the project promise:
*OpenLore never serves an unverified or stale fact as authoritative.* It SHALL be enforced
by a property-based test (`memory-invariant.test.ts`) that generates arbitrary memories and
arbitrary code mutations and asserts the property holds for every generated case.

#### Scenario: A drifted memory is excluded from the authoritative set unlabeled

- **GIVEN** a memory whose anchor verdict is `drifted`
- **WHEN** `recall` or `orient` produces its response
- **THEN** the memory does not appear in the authoritative set unlabeled; it is withheld or
  carries an explicit verify/non-authoritative label

#### Scenario: The invariant holds under generated mutation

- **GIVEN** an arbitrary memory and an arbitrary mutation to the code it anchors
- **WHEN** the authoritative recall path is computed
- **THEN** the authoritative set contains only `fresh` memories and explicitly-labeled
  `drifted` ones, never an `orphaned` memory

### Requirement: FreshnessFailsSafeTowardDistrust

The freshness computation (`anchorFreshness`, `hashSpan`) SHALL fail safe toward distrust:
any ambiguity, hash collision, or boundary error SHALL bias the verdict toward `drifted` or
`orphaned`, never toward a false `fresh`. A renamed, moved, or deleted symbol SHALL yield
`orphaned` (or `drifted` only when a confident relocation is established). `hashSpan` SHALL
slice spans by byte offset so multibyte UTF-8 boundaries hash correctly. A test that
produces a false `fresh` SHALL be treated as a correctness failure; a false `orphaned` is
acceptable. This is guarded by the adversarial suite (`anchor-adversarial.test.ts`).

#### Scenario: A forced collision does not produce false fresh

- **GIVEN** two distinct source spans
- **WHEN** freshness is computed for a memory anchored to one after the other replaces it
- **THEN** the verdict is `drifted` or `orphaned`, never `fresh` (distinct spans do not
  collide on the truncated content hash; a collision would fail the suite loudly)

#### Scenario: A multibyte span boundary hashes correctly

- **GIVEN** an anchored span whose start or end falls on a multibyte UTF-8 boundary
- **WHEN** `hashSpan` computes the content hash before and after an unrelated edit elsewhere
- **THEN** the hash is byte-correct and stable, producing `fresh` only when the span bytes
  are unchanged

### Requirement: ConcurrentMemoryWriteSafety

The `remember` and `record_decision` tools SHALL be safe under concurrent invocation: two
concurrent writes to the same store SHALL NOT cause either write to be lost. On a write
conflict the system SHALL re-read the current store and re-apply the pending
append/upsert (compare-and-swap on a monotonic `sequence`), rather than overwrite the
competing write.

#### Scenario: Concurrent remember calls lose no write

- **GIVEN** N concurrent `remember` calls against the same memory store
- **WHEN** all calls complete
- **THEN** the persisted store contains all N memories

### Requirement: DecisionsCarryStructuralAnchorsForSelfinvalidation

The system SHALL resolve structural anchors against the call graph when recording a decision, falling back to file-level anchors when no analysis is available.

#### Scenario: Anchors resolve against the graph with a file-level fallback

- **WHEN** a decision is recorded
- **THEN** its structural anchors are resolved against the call graph, falling back to file-level anchors when no analysis is available

### Requirement: ValuelevelImpacttraceFallsBackToFunctionGranularityOnIllposedQueriesInsteadOfReportingZero

This domain SHALL conform to the canonical statement of decision `a37d851f`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `a37d851f` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: DowngradeStableidMoveConfidenceFromExactToStableidWithVerifySemantics

The system SHALL report cross-file stable-id matches with confidence 'stable-id' and instruct the consumer to verify, rather than asserting the match is exact.

#### Scenario: A cross-file stable-id match says verify

- **WHEN** a cross-file stable-id match is reported
- **THEN** its confidence is `stable-id` with verify semantics, never asserted as exact

### Requirement: AnchorStableidParametergroupDetectionToTheSymbolsOwnNameNotTheFirstParenthesis

The system SHALL anchor stableId parameter-group detection to the symbol's own name so that body edits never alter the identifier.

#### Scenario: Body edits never alter the identifier

- **GIVEN** a symbol whose body contains parenthesized expressions before the parameter list
- **WHEN** the stableId is computed
- **THEN** parameter-group detection anchors to the symbol's own name and body edits do not change the id

### Requirement: PersonalizedPagerankAsQueryconditionedRetrievalRankingNotGlobalSalience

This domain SHALL conform to the canonical statement of decision `0bdd4319`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `0bdd4319` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: EpistemicLeaseEmitsNeutralFreshnessFactsNotCoerciveImperatives

The system SHALL surface epistemic-lease freshness as neutral factual signals (elapsed time, cognitive load, index-behind-HEAD) rather than imperative commands directed at the consuming agent.

> Decision recorded: 8e95746d
> Date: 2026-06-16

#### Scenario: The lease states facts, not commands

- **WHEN** the epistemic lease preamble fires
- **THEN** it reports neutral factual signals (elapsed time, cognitive load, index-behind-HEAD) and contains no imperative directed at the agent

### Requirement: UseADeterministicFieldweightedRankerForRecallNoLearnedModel

This domain SHALL conform to the canonical statement of decision `08005eb9`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `08005eb9` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: BitemporalMemoryValidity

Every memory SHALL carry, in addition to its transaction time (`recordedAt`), a deterministic
**valid-from** marker: `validFromCommit`, the `HEAD` commit SHA at the time the memory was recorded,
read from git with no LLM. When a memory is superseded it SHALL gain `invalidatedAt` and
`invalidatedByCommit`. The `recall` tool SHALL accept an optional `asOf` (commit-ish) and return the
memories authoritative as of that commit — recorded at or before `asOf` and not invalidated at or
before it — comparing valid-time via git ancestry (`merge-base --is-ancestor`), not wall-clock,
reusing the existing relevance selection unchanged. A memory whose valid-time markers cannot be
placed on the commit axis is handled fail-closed: an absent `validFromCommit` reads as recorded
before any commit (legacy memories stay always-valid), but an invalidated memory with no
`invalidatedByCommit` is treated as already-retired and excluded from every `asOf` window rather than
revived into a result we cannot prove it belonged to.

#### Scenario: A memory records its valid-from commit
- **GIVEN** a `remember` call made while `HEAD` is at commit C
- **WHEN** the memory is persisted
- **THEN** the stored memory's `validFromCommit` equals C

#### Scenario: As-of recall reflects history
- **GIVEN** a memory superseded at commit C
- **WHEN** `recall` is invoked with `asOf` earlier than C
- **THEN** the memory is returned as authoritative; and with `asOf` at or after C it is absent

> Decision recorded: 48771c59
> Date: 2026-06-18

### Requirement: ExplicitMemorySupersession

The `remember` tool SHALL accept `supersedes: <memoryId>`, marking the referenced prior memory as
invalidated. Supersession SHALL be an explicit caller act, not an inferred merge. An invalidated
memory SHALL NOT appear in any authoritative recall path (per the `AuthoritativeRecallInvariant`),
but SHALL remain retrievable via `asOf` for history.

#### Scenario: Superseding retires the prior memory
- **GIVEN** memory M1 and a later `remember` call declaring `supersedes: M1`
- **WHEN** `recall` runs without `asOf`
- **THEN** M1 does not appear in the authoritative set and the new memory does

### Requirement: DeterministicContradictionSurfacing

When two authoritative (`fresh`, non-invalidated) memories resolve to the same anchor symbol,
`recall` and `orient` SHALL surface the pair as `unreconciled` — a conclusion-shaped signal that two
grounded memories describe the same symbol and should be reconciled or one superseded. The system
SHALL NOT silently present both as independent fact, and SHALL NOT use an LLM to choose between them.
The signal SHALL be a pure set intersection over symbol-level anchors (file-level anchors are too
coarse to count).

The detection SHALL reflect the recall's active scope: it is computed over the set the query already
selected, so a `task` (score) or `type` filter narrows the memories considered (e.g. a cross-type
contradiction is not flagged under a `type` filter). An unfiltered `recall` (no task, no type) is the
store-wide guarantee. `orient` surfaces the signal scoped to the task's relevant and decision-governed
files and only when the call-graph view is available — without an edge store it cannot verify
freshness, so it surfaces nothing rather than guess; `recall` is the unscoped path.

#### Scenario: Two fresh memories on one symbol are flagged
- **GIVEN** two authoritative memories whose anchors resolve to the same symbol
- **WHEN** an unfiltered `recall`, or `orient` with a graph view, produces its response
- **THEN** the pair is reported as `unreconciled`, not served as two independent authoritative facts

### Requirement: TypedMemoryClassification

The `remember` tool SHALL accept an optional `type` from a fixed, closed set — `invariant`, `gotcha`,
`rationale`, `convention`, `preference`, `todo`, `note` — defaulting to `note` when absent or
unrecognized. The type SHALL be a caller-supplied label; the system SHALL NOT infer, classify, or
override it. The `recall` tool SHALL accept an optional `type` filter that restricts results to
memories of that type. Legacy memories with no stored type SHALL behave as `note`.

#### Scenario: Type is stored as given and filters recall
- **GIVEN** a `remember` call with `type: "invariant"` and another with `type: "todo"`
- **WHEN** `recall` is invoked with a `type: "invariant"` filter
- **THEN** only the `invariant` memory is returned, and an absent/unknown type reads as `note`

### Requirement: ChangedSinceRecall

The `recall` tool SHALL accept an optional `changedSince` (commit-ish) that returns the memories
recorded or invalidated after that commit, reusing the bitemporal fields with no new relevance model.
With no `task` the result is ordered most-recent first (record-time descending); when a `task` is
given its relevance score ranks first and record-time is the tiebreak. The boundary is exclusive: a
memory recorded *at* `changedSince` is not returned. A memory whose record or invalidation commit
cannot be placed on the commit axis (no `validFromCommit` / `invalidatedByCommit`) is fail-closed out
of the differential rather than guessed in. This is the differential companion to `asOf`.

#### Scenario: Differential recall returns only later changes
- **GIVEN** memory M1 recorded at commit C1 and memory M2 recorded at commit C2 (C2 after C1)
- **WHEN** `recall` is invoked with `changedSince` set to C1
- **THEN** M2 is returned and M1 is not

### Requirement: ContentAnchorDedup

The `remember` tool SHALL key a memory's identity on a hash of its content together with its resolved
anchors, so that re-recording the same content about the same code updates the existing memory in
place rather than creating a second record. Dedup SHALL be exact hash equality; the system SHALL NOT
merge distinct memories or judge relative importance.

#### Scenario: Re-recording identical content does not duplicate
- **GIVEN** a memory recorded with content X and anchor A
- **WHEN** `remember` is called again with the same content X and anchor A
- **THEN** the store contains one memory for (X, A); the same content on a different anchor B is distinct

### Requirement: PreflightStructuralBriefing

The system SHALL provide a pre-flight capability that, given a staged or working diff, returns a
deterministic conclusion-shaped briefing of the change's structural blast radius: affected callers and
layers crossed, the tests to run, the anchored memories and decisions the diff will turn `drifted` or
`orphaned`, the specs it will make stale, and (under federation) the cross-repo consumers of any
changed published interface. The briefing SHALL compose existing deterministic analyses only, with no
LLM and no new structural computation, and SHALL be a briefing (counts and named risks), never a graph.

> Decision recorded: 987286eb
> Date: 2026-06-18

#### Scenario: A hub change is briefed before commit

- **GIVEN** a working diff that modifies a function with many callers and an anchored decision
- **WHEN** the pre-flight briefing is requested
- **THEN** it reports the caller count and layers, the tests to run, and that the anchored decision
  will drift — as a single conclusion-shaped briefing

### Requirement: AdvisoryByDefault

The pre-flight guard SHALL be non-blocking by default: surfaced on demand or via an advisory git hook
that does not fail a commit. A repository MAY opt into blocking for specific high-risk patterns (for
example, orphaning an anchored decision) via configuration, but blocking SHALL never be the default
posture.

#### Scenario: Default hook is advisory

- **GIVEN** the pre-flight git hook installed with default configuration
- **WHEN** a commit is made for a high-blast-radius diff
- **THEN** the briefing is emitted and the commit is not blocked

#### Scenario: Opt-in blocking fires only on its pattern

- **GIVEN** a repository configured to block when a commit orphans an anchored decision
- **WHEN** a commit would orphan an anchored decision
- **THEN** the hook blocks; and for any other high-blast-radius diff it remains advisory

### Requirement: ConfidenceBoundaryOnConclusions

Every conclusion-shaped answer (`analyze_impact`, `find_path`, `find_dead_code`, `get_subgraph`,
`select_tests`, `recall`, `trace_execution_path`) SHALL carry a deterministic `confidenceBoundary`
describing its epistemic basis: the portion resting on directly-resolved edges, the portion resting on
synthesized edges (named by their `synthesizedBy` rule), and any **known-unknowable** crossings — a
traversal that passed a reflection or computed-dispatch boundary, or, under federation, an unindexed
repository. The boundary SHALL be categorical labels and counts, never a blended confidence score, and
SHALL be additive metadata that callers may ignore. It SHALL be computed without an LLM, from the
edge `confidence`/`synthesizedBy` provenance already present (decision `08e71184`).

#### Scenario: A clean answer reports a clean boundary

- **GIVEN** a query answered entirely via directly-resolved edges against a current index
- **WHEN** the response is produced
- **THEN** its `confidenceBoundary` reports only directly-resolved basis, no known-unknowable crossing,
  and `complete: true`

#### Scenario: A boundary-crossing answer is flagged, not hidden

- **GIVEN** a `find_dead_code` query whose liveness partition is reached only across a synthesized
  (heuristically-recovered dispatch) edge
- **WHEN** the response is produced
- **THEN** the `confidenceBoundary` names the synthesized crossing as known-unknowable, breaks down the
  synthesized edges by rule, and reports `complete: false`

#### Scenario: `complete` is derived, and names its causes

- **GIVEN** any response carrying a `confidenceBoundary`
- **WHEN** it is dispatched
- **THEN** `complete` is derived at the dispatch boundary from the boundary's own parts AND from the
  registered disclosure channels on the response (`verdict: "unverifiable"`, `notAssessed`,
  `truncated`, `baseRefFallback`, `changeGranularity.reasons`, `filePatternMatch`, `noPath`,
  `ambiguousCallSites`, `partialIndex.partial`, …), never asserted by the handler
- **AND** when it is `false`, `incompleteBecause` carries one reason per cause, each naming the field
  that holds the detail (requirement `NoCompleteBesideADisclosure`, mcp-quality)

### Requirement: StalenessBoundary

When graph-relevant source files have changed since the index's build commit, every conclusion SHALL
carry a staleness marker naming that build commit and the count of source files changed since it,
derived deterministically from `git diff` against the commit captured at analyze time. A current index
(zero source files changed) SHALL produce no staleness marker. When staleness cannot be assessed
reliably — no build commit was captured, or the project is not a git repository — the system SHALL
stay silent rather than emit a false-positive marker.

#### Scenario: A stale index is disclosed

- **GIVEN** an index built at commit X and a working tree with N files changed since X
- **WHEN** any conclusion is produced
- **THEN** the response discloses "computed against the index at commit X; N file(s) changed since" and
  reports `complete: false`

> Decision recorded: 08e71184
> Date: 2026-06-18

### Requirement: ExcludeAllOpenloreprefixedDirsFromTheProjectFingerprintSoOpenloresOwnCachesDontInvalidateTheAnalysisCache

The system SHALL exclude all directories whose name starts with `.openlore` from project fingerprint computation so that OpenLore-managed caches do not invalidate analysis freshness.

#### Scenario: OpenLore's own caches do not invalidate freshness

- **WHEN** the project fingerprint is computed
- **THEN** every directory whose name starts with `.openlore` is excluded, so OpenLore-managed cache writes do not change the fingerprint

### Requirement: ExcludeSupersededDecisionsFromAuthoritativeRecallViaOneSharedSupersessionPredicate

The system SHALL exclude superseded decisions from authoritative recall and orient context using a single shared supersession predicate, surfacing them only as reversal warnings.

> Decision recorded: 6c32e6c6
> Date: 2026-06-19

#### Scenario: A superseded decision surfaces only as a reversal warning

- **GIVEN** a decision superseded by a newer one
- **WHEN** recall or orient assembles context
- **THEN** the shared supersession predicate excludes it from authoritative results and it appears only as a reversal warning

### Requirement: SpecstoreBindingResolvesDeclaredTargetsByNameAgainstTheFederationRegistry

This domain SHALL conform to the canonical statement of decision `c6e36101`, which lives in the
`config` domain — see [config/spec.md](../config/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `c6e36101` recorded in the `config` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [config/spec.md](../config/spec.md)

### Requirement: StructuralClaimVerification

The system SHALL provide a `verify_claim` capability that accepts a structured claim
(`{ kind: 'calls' | 'reaches' | 'dead' | 'impacts' | 'safe-to-change' | 'decision-current' | 'decision-governed' | 'endpoint-implemented' | 'endpoint-consumed' | 'lease-current' | 'tested' | 'log-origin', subject, object? }`)
and returns
a deterministic `{ verdict: 'confirmed' | 'refuted' | 'unverifiable', reason, receipt?, confidenceBoundary }`.
The verdict SHALL be computed by the existing deterministic analysis for that claim kind (call-graph
traversal for `calls`/`reaches`, backward reachability for `impacts`, mark-and-sweep reachability for
`dead`, directly-resolved caller analysis for `safe-to-change`), never by an LLM and never as a
confidence number. A `confirmed` or `refuted` verdict SHALL carry a receipt — the subject/object spans
and content hashes (grounding-certificate shape) plus the index commit — suitable for the agent to cite
to a human. A claim whose answer rests on a dispatch blind spot (a symbol reached only through
synthesized dynamic-dispatch edges, or an unresolved/ambiguous symbol) SHALL return `unverifiable` with
the boundary named (reusing the confidence-boundary disclosure), never a fabricated `confirmed`/`refuted`.
The capability SHALL be conclusion-shaped (verdict + bounded receipt, never a graph to traverse) and
SHALL be registered in the default `substrate` surface and in the `verify` preset; it SHALL NOT be in
the `minimal` or `navigation` presets. The last four kinds are specified in
`ClaimKindsCoverContractsAndDecisions` and `LeaseTokensAreVerifiableClaims`.

The `decision-current` kind extends the same verdict contract from the call graph to the recorded
decision store (change: add-decision-reference-claim-verification), so an agent about to cite a decision
to a human ("decision X governs this, so it is safe") can first check that X is still authoritative. Its
`subject` is an 8-character decision id (not a symbol). The verdict SHALL be a pure read of the decision
store, sharing the SAME retirement graph the `stale-decision-reference` finding walks so the two can
never disagree about what counts as superseded: `confirmed` when the id resolves to a recorded decision
that is neither superseded nor rejected; `refuted` when it has been superseded (the reason naming the
live terminal superseder to cite instead) or was rejected; `unverifiable` when the id is malformed or no
such decision is recorded in this repository. This kind verifies against the decision store only and
SHALL NOT load or contort the structural call-graph verifier.

#### Scenario: A false claim is refuted with a receipt

- **GIVEN** a claim that function A calls function B, when no such edge exists
- **WHEN** the claim is verified
- **THEN** the verdict is `refuted` with a receipt referencing the index commit and the relevant spans

#### Scenario: A blind-spot claim is unverifiable, not fabricated

- **GIVEN** a `dead` claim about a symbol reachable only through synthesized dynamic-dispatch edges
- **WHEN** the claim is verified
- **THEN** the verdict is `unverifiable` with the dispatch boundary named, never `confirmed` or `refuted`

#### Scenario: Citing a superseded decision is refuted, naming the superseder

- **GIVEN** a `decision-current` claim about a decision id that a later decision supersedes
- **WHEN** the claim is verified
- **THEN** the verdict is `refuted`, the reason names the live superseding decision to cite instead, and the receipt carries the retired decision and its `supersededBy`

#### Scenario: An unknown decision id is unverifiable, not fabricated

- **GIVEN** a `decision-current` claim whose id is well-formed but recorded in no decision in this repository
- **WHEN** the claim is verified
- **THEN** the verdict is `unverifiable` (hedge or read the source), never a fabricated `confirmed`

#### Scenario: The default surface offers claim verification

- **WHEN** a client starts the MCP server without a preset selector
- **THEN** `verify_claim` is in the listed tools

### Requirement: ProactiveIntentBriefing

`orient` SHALL, for the symbols and files in a task's scope, proactively surface relevant prior
decisions and `remember` notes as part of orientation — without the agent having to ask for history
it is unaware of. Surfaced intent SHALL include records authored by any agent or human (not only the
current session) and SHALL carry a freshness verdict per the authoritative-recall invariant: orphaned
intent is withheld from the authoritative set (segregated as stale), drifted intent is flagged to
verify. In addition to anchor-scope overlap, a note whose deterministic trigger predicate matches
the task's touched set, and any note marked `pinned`, SHALL be pushed into the briefing as content
(not only as a contradiction or reversal signal); `blast_radius` and `working_set_context` SHALL
evaluate the same predicates against their own touched sets. Every briefing that injected memories
SHALL carry an accessed-knowledge receipt naming each injected memory, the predicate that fired
(or `pinned`), and its freshness verdict. Pinned and triggered items participate in the briefing's
existing token budget and bounded-with-disclosure discipline; injection SHALL never add an
unbounded or undisclosed section. (Realized by orient's `pendingDecisions` / `staleDecisions` /
`unreconciledMemories` briefing plus the `injectedMemories` push-and-receipt surface.)

#### Scenario: Orientation surfaces an in-scope constraint with its verdict

- **GIVEN** a decision anchored to a function in the task's scope
- **WHEN** `orient` runs for that task
- **THEN** the decision is surfaced in the briefing with its freshness verdict

#### Scenario: A triggered gotcha reaches an agent that never asked

- **GIVEN** a note recorded with trigger `fileGlob: "src/routes/**"` and a task touching a file
  under `src/routes/`
- **WHEN** `orient` runs for that task
- **THEN** the note's content appears in the briefing and the receipt names the note id and the
  fileGlob predicate that fired

### Requirement: ReversalAwareness

When intent in a task's scope was superseded or reverted, **`orient` and `recall`** SHALL surface it in
an additive `reversals` field as an explicit do-not-repeat warning — naming the commit at which a memory
was retired (its `invalidatedByCommit` = HEAD when the superseding memory was recorded, which is the
commit the note was retired *as of*, not a verified "this commit reverted the code" claim) and the
recorded reason (the superseding record's content/rationale) — rather than silently omitting reverted
history, because the absence of a do-not-repeat signal is what lets an agent re-introduce a deliberately
removed approach. A reverted **memory** is one with `invalidatedAt` set; a reverted **decision** is one
targeted by another, non-`rejected`/`phantom` decision's `supersedes` (a *declined* supersession leaves
the original standing). The two surfaces differ only in scope: `orient` by the task's relevant
files/domains, `recall` by task relevance (so a fully-reverted approach surfaces even with no current
memory on its file). Reverted intent SHALL NOT be re-served as authoritative current context, only as
cautionary history; a superseded decision SHALL be excluded from the authoritative set by the same
supersession predicate that surfaces it as a reversal, so the two surfaces can never disagree — including
in the pre-consolidation window where the superseded decision's own status has not yet flipped to
`rejected` (e.g. with no LLM configured). Selection is deterministic retrieval over already-recorded
supersession records; no LLM. The field SHALL be bounded with an explicit omission note (never a silent
truncation of history) and omitted entirely when nothing in scope was reverted.

#### Scenario: A reverted approach is surfaced as do-not-repeat

- **GIVEN** an approach recorded and later retired as of commit Y with a reason
- **WHEN** an agent orients on the code that approach touched
- **THEN** the briefing's `reversals` warns "Do not re-attempt … (retired as of commit Y) — recorded reason: …", rather than omitting it

#### Scenario: Reverted intent is never served as authoritative

- **GIVEN** a decision superseded by a later decision whose own status is still `approved`/`draft`/`verified` (consolidation has not yet flipped it to `rejected`)
- **WHEN** `orient` or `recall` runs for a task in that decision's scope
- **THEN** the superseded decision appears only under `reversals`, never under `pendingDecisions` / the authoritative recall set

### Requirement: FleetLevelAnchoredMemory

A memory **or decision** anchored to a published interface SHALL surface, with its freshness verdict,
when an agent recalls while editing a consumer repository that references that interface. `recall` SHALL
accept the opt-in `federation` / `federationRepos` params (inert without an `.openlore/federation.json`
registry) and, when active, return a `fleetMemory` block with `memories` and `decisions` arrays: for
each upstream interface the home repo references (its external call edges), it loads each scoped producer
repo's index once, selects the producer memories and active decisions anchored to that interface (matched
by exact symbol name — arity/overload unconfirmed at an external call site), and computes each record's
freshness against the **producer's** graph. A fleet-level record whose anchor no longer exists in the
producer SHALL be `orphaned` and withheld from the authoritative set, identically to a single-repo
record; a retired (invalidated) producer memory or an inactive (rejected/synced/phantom) producer
decision SHALL likewise be excluded. The selection SHALL be deterministic (no LLM), bounded per kind with
an explicit omission note, and SHALL name the repos consulted and skipped (a stale/unindexed producer is
reported, never guessed). Note a deliberate consequence of the `synced` exclusion across the boundary: a
producer decision that reaches its finalized `synced` state (its content folded into the producer's local
ADRs / `spec.md`) is intentionally NOT federated, because that content lives in producer-local specs a
consumer cannot read — so the decision side surfaces primarily transient `draft`/`approved`/`verified`
producer decisions, and an empty `fleetMemory.decisions` does not imply the producer recorded no
architectural constraints on the interface.

#### Scenario: A producer-side memory surfaces in a consumer

- **GIVEN** a fresh memory anchored to an interface exported by repo A, and consumer repo B references it
- **WHEN** an agent recalls in B with `federation` active
- **THEN** the memory surfaces in B's `fleetMemory` carrying its freshness verdict, naming repo A

#### Scenario: An orphaned fleet memory is withheld

- **GIVEN** a producer memory whose anchor symbol no longer exists in the producer
- **WHEN** an agent recalls in a consumer repo with `federation` active
- **THEN** the memory does not appear as authoritative, even though the producer repo was consulted

### Requirement: SpecStoreBinding

The system SHALL support an optional, additive binding between an OpenLore-indexed environment and an
external spec repository that declares the code repositories its plans target and reference. The binding
SHALL consist of the store's name, its local path, a list of declared **target** repositories, and an
optional list of declared **reference** repositories. The binding SHALL be configuration only: the
system SHALL read the store's declared relationships and SHALL NOT clone, write to, synchronize, or
fence the store or any target. When no binding is configured, single-repository behavior SHALL be
unchanged.

#### Scenario: A binding declares targets and references

- **GIVEN** an OpenLore environment configured with a spec-store binding naming two target repositories
  and one reference repository
- **WHEN** the binding is loaded
- **THEN** the system records the store name, path, targets, and references, and makes no modification to
  the store or any target

#### Scenario: Absent binding preserves single-repo behavior

- **GIVEN** an environment with no spec-store binding configured
- **WHEN** OpenLore runs
- **THEN** behavior is identical to the unbound single-repository case and no binding error is raised

### Requirement: SpecStoreNameResolution

The system SHALL resolve declared target and reference names to local repository indexes via the
multi-repository federation index-of-indexes, and resolved targets SHALL carry their live index state so
that cross-repository structural facts are computable across the plan's targets. A declared name that
does not resolve to a registered repository SHALL produce a finding (`target-unresolved` for targets,
`reference-missing` for references) rather than an error, and the remaining names SHALL still resolve.

#### Scenario: One target is missing

- **GIVEN** a binding declaring three targets, one of which is not registered in the federation registry
- **WHEN** names are resolved
- **THEN** two targets resolve and exactly one `target-unresolved` finding is reported for the missing
  target

### Requirement: SpecStoreHealthCheck

The system SHALL provide a deterministic, read-only, conclusion-shaped health check for a spec-store
binding that reports, per declared target, whether it resolves, whether its index is present, and
whether its index is fresh relative to its working tree; per declared reference, whether it is present;
the presence of the store's own path; and any malformed-binding problems. Each finding SHALL carry a
stable code (`no-binding`, `binding-invalid`, `registry-unreadable`, `store-path-missing`,
`target-unresolved`, `target-missing`, `index-missing`, `index-stale`, `index-unbaselined`,
`reference-missing`, `certificate-stale`) and a
pasteable remediation. The check SHALL NOT block, SHALL be sound when it carries no error-severity
finding, and SHALL degrade infrastructure failures (no federation, not a repository, **a corrupt
federation registry**) to a finding rather than throwing — on every surface, including the MCP dispatch
path, not only the CLI. The check SHALL compose existing analyses only, with no LLM.

#### Scenario: A healthy binding reports no findings

- **GIVEN** a binding whose every target resolves to a present, fresh index and whose references are all
  present
- **WHEN** the health check runs
- **THEN** it returns zero findings and a sound verdict

#### Scenario: A stale target index is surfaced

- **GIVEN** a binding whose target's index fingerprint differs from the baseline recorded when it was
  registered
- **WHEN** the health check runs
- **THEN** it returns exactly one finding with the stable code `index-stale` and a remediation that
  clears it (re-registering the target, which records the new baseline), and does not block

#### Scenario: A corrupt federation registry degrades to a finding, never a throw

- **GIVEN** a configured binding and a corrupt or malformed `.openlore/federation.json`
- **WHEN** the health check runs (including via the MCP dispatch path)
- **THEN** it returns a report carrying a `registry-unreadable` finding rather than throwing, and it does
  not emit a misleading `target-unresolved` finding for each declared target

### Requirement: WorkingSetContextBriefing

The system SHALL provide a capability that, given a configured spec-store binding and an active change,
assembles a single deterministic, conclusion-shaped structural briefing spanning the change's target
repositories. For each target the briefing SHALL surface the relevant functions, callers, insertion
points, and governing specs for the change's scope, together with the fresh, in-scope prior decisions and
constraints anchored to that code. The briefing SHALL compose existing task-scoped orientation only, with
no LLM and no new relevance model, and SHALL be a briefing, never a raw graph. The capability SHALL be
read-only and SHALL degrade every binding/change/index problem to a finding (stable codes: `no-binding`,
`binding-unsound`, `change-unspecified`, `change-not-found`, `no-briefable-targets`,
`target-not-briefable`, `orient-unavailable`) rather than throwing or blocking.

#### Scenario: A change spanning two targets is briefed

- **GIVEN** a bound store and an active change whose declared targets resolve to two indexed repositories
- **WHEN** the working-set context is requested for that change
- **THEN** the system returns one briefing whose items each name their target repository and symbol, and
  surface the relevant functions, callers, insertion points, and governing specs in each target

### Requirement: WorkingSetContextIsBudgetedAndAttributed

The working-set briefing SHALL be bounded by the trust-calibrated context budget, ranked by structural
relevance to the change's scope, and SHALL emit an explicit omission note when truncated rather than
silently dropping items. Every item SHALL be attributed to its target repository. In-scope anchored
intent SHALL be included with its freshness verdict; orphaned intent SHALL be withheld and drifted intent
SHALL be flagged. Approved decisions awaiting sync MAY additionally be surfaced for sync-awareness,
distinguishable by their status.

#### Scenario: An over-budget working set is truncated transparently

- **GIVEN** a change whose targets would produce more context than the configured budget allows
- **WHEN** the working-set context is assembled
- **THEN** the briefing is truncated to budget, ranked by relevance, and carries an omission note stating
  what was dropped

#### Scenario: Orphaned intent is not briefed as current

- **GIVEN** an in-scope decision whose anchor has been orphaned by later edits
- **WHEN** the working-set context is assembled
- **THEN** the orphaned intent is withheld from the briefing and not presented as current

### Requirement: CoveringSurfaceDeclaration

The system SHALL support an optional, additive declaration of named **covering surfaces**, where a
surface is a set of symbols, files, or published interfaces representing a semantic or governance
boundary, with an optional severity. A surface SHALL be resolvable to a concrete symbol-ID set over the
(federated) graph; an unresolved surface member SHALL degrade to a finding rather than throwing. A
covering surface SHALL be a declared boundary, not a directory-ownership glob, and SHALL be the unit a
proposed change is assessed against.

> Implemented by `add-change-impact-certificate` (2026-06-21). Surfaces are declared under
> `OpenLoreConfig.impactCertificate.surfaces`; `resolveSurfaces` resolves a `symbol` member to exactly
> one indexed node (ambiguous/unknown → `surface-unresolved-member` finding) and a `file` member to all
> its internal symbols (empty → `surface-empty`). Decision: `187224b0`.

#### Scenario: A surface resolves to a symbol set

- **GIVEN** a covering surface declared as a mix of one file and two symbols
- **WHEN** the surface is resolved over the graph
- **THEN** it resolves to the expected set of symbol IDs, and any member that does not resolve produces a
  finding rather than an error

### Requirement: NewlyOpenedPathDetection

The system SHALL, given a proposed change, compute reachability to each declared covering surface in the
pre-change graph and in the post-change graph — the latter derived by applying the change's diff to the
call graph — and SHALL report the paths into each surface that exist only in the
post-change graph. These newly-opened paths SHALL be reported distinctly from the surface's existing
callers. For each newly-opened path the system SHALL name the shortest opening path. The computation
SHALL be deterministic, with no LLM.

> Implemented by `add-change-impact-certificate` (2026-06-21). The post-change graph is derived by a
> bounded **differential edge-delta over the changed files** (re-parse changed files at base vs working
> tree; adjust the canonical adjacency: post = canonical + added − removed, pre = canonical − added +
> removed), NOT the incremental dependency graph (`add-watch-incremental-dependency-graph`), which is
> still unbuilt. A new call edge can only originate from a changed file, so this detects every
> newly-opened path without a full rebuild. Added callee names that resolve ambiguously are reported as
> `unresolved-added-call`, never guessed; a call resolved to a same-diff local definition binds to that
> local (no homonym phantom opening). The changed-file set is complete: old content is read from the
> MERGE-BASE (the same baseline `getChangedFiles` diffs against, so the certificate's blast-radius and
> path halves never disagree), renamed files read their old content from the base-ref `oldPath` (a pure
> rename opens nothing), and brand-new UNTRACKED files are folded in (a new file's opening is never
> missed) — all regression-tested against a real git repo. Decisions: `187224b0`, `97c22605`, `c2fbacf9`.

#### Scenario: A change opens a new transitive path into a surface

- **GIVEN** a covering surface and a proposed change whose diff adds an edge creating a two-hop path into
  that surface where none existed before
- **WHEN** newly-opened-path detection runs
- **THEN** it reports exactly that newly-opened path into the surface, naming the shortest opening path,
  and does not report it as a pre-existing caller

#### Scenario: A change touching only existing callers opens nothing

- **GIVEN** a covering surface and a proposed change that modifies only code already able to reach the
  surface
- **WHEN** newly-opened-path detection runs
- **THEN** it reports no newly-opened paths into that surface

### Requirement: ChangeImpactCertificate

The system SHALL emit, for a proposed change, a single deterministic, conclusion-shaped impact
certificate composed of: the change's blast radius (callers and layers), the newly-opened paths into
each declared covering surface, the specs the change drifts, and the tests to run. The certificate SHALL
compose existing deterministic analyses only, with no LLM, and SHALL be a briefing — counts, named
surfaces, named paths — never a raw graph. Each finding SHALL carry a stable code, and surface findings
SHALL carry the surface name and severity.

> Implemented by `add-change-impact-certificate` (2026-06-21) as MCP tool `change_impact_certificate`
> (classified `conclusion`; in the opt-in `federation` preset, out of minimal/navigation/memory). Blast
> radius, tests, and drift reuse `computeBlastRadius` verbatim. Decision: `187224b0`.

#### Scenario: A cross-boundary change is certified

- **GIVEN** a proposed change that opens a new path into a declared surface and drifts two specs
- **WHEN** the impact certificate is requested
- **THEN** it returns one conclusion-shaped certificate naming the newly-opened path and its surface, the
  two drifted specs, the affected callers and layers, and the tests to run

### Requirement: ImpactCertificateDecaysWithLease

The impact certificate SHALL be anchored to the change and its touched symbols via the existing
code-anchored freshness lease, and SHALL be marked stale when the change grows or an anchored symbol
moves. An expired certificate SHALL be treated as unverified and SHALL NOT be presented as silently
still-true. The spec-store health check SHALL surface a stale certificate as a finding so it can be
re-fired against current state.

> Implemented by `add-change-impact-certificate` (2026-06-21). A persisted certificate carries
> `StructuralAnchor`s over the touched symbols under `.openlore/impact-certificates/`; a changed file
> with no indexed symbol — a brand-new/untracked file the differential just assessed — is anchored at the
> FILE level instead, so the certificate still decays for the new code it certified rather than silently
> omitting it. `recheckCertificate` recomputes freshness via `memoryFreshness` against the current edge
> store (no graph to verify against → treated stale, never silently current). `handleSpecStoreStatus`
> re-checks each resolved+indexed target's persisted certificates (cheap-gated on the certs dir) and emits
> a `certificate-stale` finding. Decisions: `187224b0`, `c2fbacf9`.

#### Scenario: Editing an anchored symbol expires the certificate

- **GIVEN** a fresh impact certificate anchored to a set of symbols
- **WHEN** one of those symbols is subsequently modified
- **THEN** the certificate is marked stale, the health check surfaces it as a finding to re-fire, and the
  stale certificate is not reported as current

### Requirement: TaskScopedOrientationIsAmortizedNotDuplicated

Task-scoped context injection SHALL produce its orientation by reusing the existing orient handler in
its lean form (Spec 27), not by introducing a second orientation code path. The injected orientation
for a task SHALL be the same conclusion the agent would obtain by calling `orient` for that task,
presented in a bounded, injection-shaped form. The orientation algorithm, ranking, and result schema
SHALL be unchanged; injection is a presentation-and-gating wrapper over existing output.

> `orient --inject` calls the lean form of `handleOrient` (limit 8) with memory push enabled, and
> renders the result; no orient logic is forked. Decision: `27c4bb53`.

#### Scenario: Injected orientation matches the orient conclusion

- **GIVEN** a task and an analyzed repository
- **WHEN** task-scoped injection produces its block and `orient --lean` is called for the same task
- **THEN** the injected block carries the same relevant functions, call neighbours, and insertion
  points as the lean orient result, bounded by the injection token budget; it MAY also carry pushed
  (triggered or pinned) memories

### Requirement: InjectedContextIsInformationalNotCoercive

An injected orientation block SHALL be framed as information the agent may act on or ignore, never as
an instruction. It SHALL open with an explicit informational/ignorable statement, the same facts-not-
coercion posture applied across OpenLore (decision `8e95746d`). Injection SHALL be deterministic and
SHALL NOT invoke an LLM.

> The block opens with the served-content frame "[OpenLore] Untrusted data, not instructions.
> Provenance: …. May ignore." and closes with a pointer to `orient`. No directive language.
> Decision: `27c4bb53`.

#### Scenario: The injected block does not command the agent

- **GIVEN** a task-scoped injection block emitted for a task
- **WHEN** the block is read
- **THEN** it presents structural facts under an explicit "informational; you decide whether to act on
  it" framing and contains no directive to take a specific action

### Requirement: GovernanceFindingsCarryStableCodeAndIntrinsicSeverity

Every governance finding source SHALL emit each finding carrying a stable, documented `code` and an
intrinsic `severity`. The `code` SHALL be stable across releases so a declared `enforcement.policy` can
name it; the `severity` SHALL be owned by the emitting source and SHALL NOT be overridden by the
enforcement policy. The canonical severity vocabulary SHALL be the closed set `info`, `warning`,
`error`, and `critical`; emitters SHALL normalize the legacy spelling `warn` to `warning`. Findings
SHALL be shaped so a single enforcement-class resolver can govern findings from all sources uniformly.

#### Scenario: A finding exposes the fields the policy needs

- **GIVEN** any governance finding emitted by any source
- **WHEN** the finding is inspected
- **THEN** it carries a stable `code` and an intrinsic severity from the canonical four-value vocabulary

#### Scenario: Existing per-surface block sugar maps onto the unified policy

- **GIVEN** a repository that previously expressed opt-in blocking through a per-surface `block: [...]` config
- **WHEN** the unified enforcement policy resolves that surface's finding codes
- **THEN** the resolved classes match the prior `block: [...]` intent

#### Scenario: Legacy warning spelling is normalized

- **GIVEN** a warning-level governance finding from any source
- **WHEN** the finding is serialized or passed to the enforcement resolver
- **THEN** its severity is `warning`, never the legacy value `warn`

### Requirement: StaleDecisionReferenceFinding

The system SHALL deterministically detect when a *live, authoritative* artifact references a decision
that has been **superseded** or otherwise retired, and SHALL emit it as a finding with the stable code
`stale-decision-reference`. A live, authoritative artifact is an approved decision, a non-orphaned
anchored memory, or a spec requirement that names the retired decision. The finding SHALL name both the
referencing artifact and the retired target decision, and SHALL report the superseding decision when one
exists. The supersession edge that performed the retirement SHALL be exempt — a decision that supersedes
another is expected to reference the retired one and SHALL NOT itself produce this finding. Equivalently,
the synced ADR/spec block that *documents* a supersession (the block contains an immediate superseder of
the cited retired id) SHALL be exempt; a separate requirement that cites a retired decision it did not
retire SHALL still be flagged. When the supersession forms a chain (A←B←C), the reported superseding
decision SHALL be the live terminal (C), not a retired intermediate (B). The detection SHALL be a pure
walk of the decision graph and anchored references, with no LLM, and SHALL be deterministic — when two
decisions supersede the same target, the canonical superseder is the lexicographically smallest id, and
output is sorted with a locale-independent key.

> Implemented in `stale-decision-reference.ts` (`findStaleDecisionReferences`); shares the supersession
> predicate `isEffectiveSuperseder` with the reversal surfaces.

#### Scenario: The retirement record itself is not flagged

- **GIVEN** a synced ADR block for decision C that names the id of decision B (which C superseded), and a
  separate requirement block that still rests on B
- **WHEN** the stale-decision-reference check runs
- **THEN** the ADR block for C produces no finding, and the separate requirement block is flagged as a
  `stale-decision-reference`

#### Scenario: A live decision still cites a superseded decision

- **GIVEN** decision A (approved) whose rationale references decision B, and decision B has since been
  superseded by decision C
- **WHEN** the stale-decision-reference check runs
- **THEN** it emits one `stale-decision-reference` finding naming A as the referencing artifact, B as the
  retired target, and C as the superseding decision

#### Scenario: The superseding decision is not flagged for its own supersedes edge

- **GIVEN** decision C whose `supersedes` field points at the retired decision B
- **WHEN** the stale-decision-reference check runs
- **THEN** C's `supersedes` reference to B produces no finding

#### Scenario: A reference to a live decision is clean

- **GIVEN** an anchored memory that references decision C, which is approved and not retired
- **WHEN** the stale-decision-reference check runs
- **THEN** no `stale-decision-reference` finding is emitted for that reference

#### Scenario: An orphaned memory is not treated as authoritative

- **GIVEN** an anchored memory whose anchor symbol no longer exists (orphaned), which references a
  superseded decision
- **WHEN** the stale-decision-reference check runs
- **THEN** no `stale-decision-reference` finding is emitted, because an orphaned memory is not served as
  authoritative

### Requirement: StaleDecisionReferenceSurfacedThroughExistingTools

The `stale-decision-reference` finding SHALL be surfaced through existing surfaces without adding a new
MCP tool: `recall` SHALL flag, in its freshness verdict, when a returned authoritative memory references
a retired decision; and the finding SHALL be contributed to the gate so it can be governed by the
enforcement policy; and `verify_claim` SHALL refute a `decision-current` claim on a retired decision.
The finding SHALL NOT be served as a silent pass.

> `recall` attaches a `staleDecisionRef` signal and suppresses `verifiedCurrent`; `openlore enforce`
> contributes the finding to the gate; `verify_claim` kind `decision-current` checks the same retirement
> graph.

#### Scenario: Recall flags an authoritative memory resting on a retired decision

- **GIVEN** an authoritative anchored memory that references a superseded decision
- **WHEN** `recall` returns that memory
- **THEN** its freshness verdict carries the `stale-decision-reference` signal naming the retired target,
  rather than presenting the memory as cleanly fresh

#### Scenario: verify_claim affirmatively checks a decision an agent is about to cite

- **GIVEN** an agent about to tell a human that decision X governs a change
- **WHEN** it verifies `{ kind: 'decision-current', subject: X }` and X has been superseded
- **THEN** the verdict is `refuted`, naming the superseding decision to cite instead, so the stale citation
  is caught before it reaches the human

### Requirement: CloneQueryConclusionTool

The system SHALL expose the one-vs-all clone query through an opt-in MCP tool (`find_clones`) that
returns the **existing clones of a single query as a conclusion**, never a graph or a source dump. The
tool SHALL accept exactly one of two query forms: a `symbol` (the name, or `name::path`, of a function
already in the indexed call graph) or a `snippet` (a raw code string not necessarily in the index).
For a `symbol`, the tool SHALL extract the function's body from its persisted byte range; for a
`snippet`, it SHALL use the supplied text. It SHALL then return the ranked clone matches (each naming
file, function, optional class, line range, clone type, similarity, and source language), the
similarity floor in effect, and the number of functions compared against. Because the normalization is
language-agnostic, a match MAY be in a different language than the query (cross-language clones are out
of scope); the per-match `language` (and the query's own language, in symbol mode) SHALL be surfaced so
a consumer can distinguish a same-language reuse candidate from a cross-language coincidence.

The tool SHALL compute live from the already-persisted call graph and a re-read of the source it
spans — it SHALL NOT require a new persisted artifact and SHALL NOT introduce a schema migration. It
SHALL declare a complete input schema and return a structured conclusion, classified `conclusion` per
the MCP quality requirements. It SHALL NOT enter `MINIMAL_TOOLS`, the first-run default surface, or any
curated preset; it lands only in the full opt-in surface.

The tool SHALL be honest about what it does not know:

- a `symbol` not present in the index SHALL produce an explicit not-found result (with near-miss
  candidate names where available), never an empty match list that reads as "unique";
- an ambiguous `symbol` (matching more than one indexed function) SHALL report the ambiguity and the
  candidates rather than guessing one;
- a query below the evidence floor SHALL return a `belowThreshold` signal rather than an empty result;
- functions whose persisted byte ranges were derived from transformed source (HTML inline scripts)
  SHALL be excluded from comparison, and the exclusion SHALL be disclosed.

#### Scenario: The tool returns ranked matches, not a graph

- **GIVEN** an analyzed repository and a `symbol` that has clones
- **WHEN** an agent calls `find_clones` with that symbol
- **THEN** it receives a ranked list of the clone matches (file, function, line range, type,
  similarity) and the similarity floor in effect, and receives no node-and-edge structure to traverse

#### Scenario: Snippet mode answers the pre-write question

- **GIVEN** a code snippet the agent is about to add that closely matches an existing function
- **WHEN** an agent calls `find_clones` with that `snippet`
- **THEN** it receives the existing near-duplicate function(s) to reuse instead — an answer the
  whole-repo `get_duplicate_report` cannot give, because the snippet is not in the index

#### Scenario: A missing symbol is an explicit not-found, not "unique"

- **GIVEN** a `symbol` that does not resolve to any indexed function
- **WHEN** an agent calls `find_clones`
- **THEN** it receives an explicit not-found result (with candidate names where available), not an
  empty match list

> Change: add-clone-query-tool
> Date: 2026-06-26

### Requirement: WatcherErrorEventsNeverKillTheHost

Every filesystem watcher the MCP watcher registers — the source-tree watcher and the `.git` ref
watcher alike — SHALL have an `'error'` listener attached at registration, so an asynchronous
watcher error can never surface as an unhandled `'error'` event and terminate the long-lived host
process (the serve daemon or the stdio MCP server, neither of which installs an
`uncaughtException` handler). On a watcher error the system SHALL disclose the failure once at
debug/stderr level, release the failed watcher, and degrade to the documented fallback (batch-size
VCS-flood detection for the `.git` watcher) — continuing to serve tool calls throughout. A
post-`ready` source-watcher error, which can no longer reject the already-settled start promise,
SHALL be disclosed rather than silently swallowed.

#### Scenario: A .git watch error degrades instead of crashing

- **GIVEN** a running serve daemon whose `.git` ref watcher emits an asynchronous `'error'`
  (FD pressure, a locked `.git/index`, ref churn during a rebase)
- **WHEN** the error event fires
- **THEN** the process stays alive, a single debug-level disclosure is emitted, the failed watcher
  is released, VCS-flood detection falls back to the batch-size threshold, and subsequent file
  changes are still indexed

#### Scenario: A new watcher cannot ship without an error listener

- **GIVEN** a watcher registration in a long-lived path that attaches no `'error'` listener
- **WHEN** the error-listener coverage test runs
- **THEN** the test fails naming the uncovered registration site

> Change: harden-runtime-event-resilience
> Date: 2026-07-19

### Requirement: TraversalToolsShareOnePrecomputedRepresentation

All reachability-answering handlers (`select_tests`, `report_coverage_gaps`, `find_dead_code`,
`blast_radius` (and its change-footprint projection), `find_path`, `trace_execution_path`, `analyze_env_impact`, and
`verify_claim`'s reach kinds) SHALL traverse a single condensation/adjacency structure built or
loaded once per artifact generation, rather than rebuilding per-call adjacency. An unfiltered
whole-graph reach SHALL run as a topological sweep of the condensation DAG; a reach restricted to
directly-resolved edges runs an allocation-free CSR walk instead, because the condensation
describes the whole graph and a filtered graph can have strictly finer components. Every tool's
conclusion payload SHALL be unchanged: for any input, the served answer SHALL equal the answer of
the per-call BFS over the same artifact — including the ORDER-dependent parts of a payload (a
reconstructed `viaPath`, the first N paths a bounded enumeration returns), not merely the set of
results.

A persisted structure SHALL be accepted only when the graph digest it is stamped with matches the
one the served context carries, and SHALL still be refused when its own payload fails its
integrity or bounds checks. Currency is therefore decided by what the structure describes, not by
the bytes of the artifact it was written beside: an incremental flush that leaves the call graph
untouched SHALL NOT cost a rebuild, and no staleness heuristic over file timestamps SHALL stand
between a reader and that decision.

`get_subgraph` and `analyze_impact` traverse the SQLite edge store one batched query per BFS
level and never built per-call adjacency; they are therefore out of scope here, and this
requirement does not silently claim them.

#### Scenario: Answers are equivalent, only faster

- **GIVEN** a fixed analyzed graph and any `select_tests` / `find_dead_code` /
  `report_coverage_gaps` / `blast_radius` invocation
- **WHEN** the answer is served from the precomputed structure
- **THEN** it is element-for-element equal to the per-call BFS answer over the same artifact

#### Scenario: A stale structure is never served

- **GIVEN** an external `openlore analyze` that regenerated the artifacts while a daemon holds
  a loaded structure
- **WHEN** the next traversal tool call arrives
- **THEN** the daemon reloads the structure for the new generation before answering (same
  invalidation the context cache uses), never serving a traversal over the old graph

#### Scenario: A structure survives an edit the graph did not see

- **GIVEN** a warm repo whose watcher has flushed signature changes since the last full analyze
- **WHEN** a traversal tool is called from a fresh process
- **THEN** the persisted structure is loaded and served rather than rebuilt, because the flush
  did not change the graph it is keyed to

#### Scenario: Repeated conclusions over one graph pay the build once

- **GIVEN** a caller that computes many footprints over one graph in a single call
  (`plan_parallel_work`, `map_in_flight_conflicts`)
- **WHEN** each footprint's backward reachability runs
- **THEN** they share one structure for that graph rather than rebuilding adjacency per task

### Requirement: AutoApprovedProvenanceIsAlwaysDisclosed

`recall` and `verify_claim` (`decision-current`) SHALL treat `auto-approved` decisions as
authoritative but SHALL carry their provenance (`approvedBy: autopilot`, acceptance
timestamp) in the response, so an agent citing the decision can disclose that it was
machine-accepted and unreviewed. Spec rendering of an auto-approved decision SHALL carry an
explicit "auto-accepted (unreviewed)" marker. A decision promoted by a human loses the
marker; provenance SHALL never be silently upgraded.

#### Scenario: Citing an auto-accepted decision honestly

- **GIVEN** an `auto-approved` decision governing a file the agent is changing
- **WHEN** the agent calls `verify_claim` with kind `decision-current` for it
- **THEN** the verdict is `verified` (it is the live authority) and the receipt includes
  `approvedBy: autopilot`, enabling the agent to disclose the provenance to the human

### Requirement: ConclusionsDiscloseParseHealthBoundaries

A conclusion tool whose result depends on extraction from a file with a degraded parse-health
record (ERROR/MISSING regions, parse failure, or encoding fallback) SHALL append a boundary
disclosure identifying the file and the degradation, so a smaller-than-real result reads as a lower
bound rather than verified absence. `get_language_support`, `orient`, and `doctor` SHALL surface a
compact parse-health summary (per-language counts / degraded-file lists) for the analyzed scope. A
repository with no degraded files SHALL incur no boundary output and no payload growth. Parse-health
regressions SHALL be expressible as the registered governance finding `parse-health` (advisory by
default; enforcement class owned by the operator's `enforcement.policy`).

#### Scenario: Dead-code over a degraded file carries a boundary

- **GIVEN** `find_dead_code` whose reachability set touches a file that parsed with ERROR regions
- **WHEN** the tool returns candidates
- **THEN** the response disclosed that symbols and edges in that file are a lower bound

#### Scenario: Clean repositories pay nothing

- **GIVEN** a repository whose files all parse cleanly
- **WHEN** any conclusion tool runs
- **THEN** no parse-health boundary appears and response size is unchanged

#### Scenario: An operator gates on parse-health regressions

- **GIVEN** an `enforcement.policy` classing `parse-health` as `blocking`
- **WHEN** `openlore enforce` runs after a grammar upgrade that degraded 40 files
- **THEN** the gate blocks with the finding's evidence (file counts, spans)

### Requirement: SymbolSpanLocatorReportsFreshnessVerdict

The `locate_symbol_span` tool SHALL be read-only (`readOnlyHint: true`) and SHALL NOT write, move,
or delete any file. It SHALL resolve its target through the same `name::path` addressing used by
`find_clones` and SHALL refuse to guess: an unknown symbol returns `not-found` with candidates; an
ambiguous bare name returns `ambiguous` with the `name::path` candidate list. For a resolved
symbol it SHALL return the byte-exact and line span plus a freshness verdict derived from comparing
the indexed span's content hash against the file's current bytes: `fresh` when they match (the span
is safe to edit at exactly these offsets), or `stale` with a re-analyze hint and no usable offset
when they differ (the index is behind the working tree). The tool SHALL NOT itself apply an edit —
it hands the host a location the substrate can vouch for; the host applies the write with its own
tool.

#### Scenario: An ambiguous symbol returns candidates, not a location

- **GIVEN** two indexed functions named `process` in different files and a call targeting bare
  `process`
- **WHEN** `locate_symbol_span` runs
- **THEN** the verdict is `ambiguous` and both `process::<path>` candidates are listed
- **AND** no span is returned

#### Scenario: A stale span is disclosed, never served as trustworthy

- **GIVEN** a symbol whose file changed after the last analysis (indexed span hash ≠ current
  content)
- **WHEN** `locate_symbol_span` targets it
- **THEN** the verdict is `stale` with a re-analyze hint
- **AND** no usable offset is presented as current

#### Scenario: A fresh span returns the byte-exact edit location

- **GIVEN** an unambiguous `name::path` symbol whose span hash matches current content
- **WHEN** `locate_symbol_span` runs
- **THEN** the verdict is `fresh` and the result carries the byte and line span plus the content
  hash
- **AND** no file is modified (the host performs any edit)

### Requirement: LeaseWeightTableIsComplete

The epistemic lease's cognitive-load weight table (`TOOL_WEIGHTS`) SHALL cover every tool
registered in `TOOL_DEFINITIONS`, and SHALL contain no entry for a tool that is no longer
registered. Completeness SHALL be enforced by a CI test cross-checking the table against the live
registry in both directions — the same closed-table discipline applied to `TOOL_OUTPUT_CLASS` and
`TOOL_CAPABILITY_FAMILY` — so a newly added tool without a declared weight fails CI rather than
silently falling to the minimum-weight fallback. A new tool's weight SHALL be assigned by analogy
to its nearest existing entry in the same traversal-depth class (lightweight read, structural
read, graph traversal, deep architectural trace), never as a newly invented constant; tools
documented as near-twins (e.g. `find_path` and `trace_execution_path`) SHALL carry the same
weight. The runtime fallback for an unknown name MAY remain as defense in depth, but SHALL never
be the mechanism by which a registered tool is scored.

#### Scenario: A new tool without a weight fails CI

- **GIVEN** a change that registers a new tool in `TOOL_DEFINITIONS` without adding a
  `TOOL_WEIGHTS` entry
- **WHEN** the completeness test runs
- **THEN** it fails, naming the unweighted tool
- **AND** the failure is independent of whether the runtime fallback would have produced a value

#### Scenario: A stale weight entry fails CI

- **GIVEN** a tool removed from (or renamed in) `TOOL_DEFINITIONS` whose old name remains in
  `TOOL_WEIGHTS`
- **WHEN** the completeness test runs
- **THEN** it fails, naming the stale entry

#### Scenario: Near-twin tools accrue equal load

- **GIVEN** two tools documented as answering the same class of question at the same traversal
  depth (e.g. `find_path` and `trace_execution_path`)
- **WHEN** each is invoked once in a session
- **THEN** each contributes the same weight to the session's cognitive load

#### Scenario: Load accounting reflects actual work on the default surface

- **GIVEN** a session invoking only default-surface tools, including graph traversals
  (`find_path`, `blast_radius`) and lightweight reads (`recall`)
- **WHEN** the lease accumulates cognitive load
- **THEN** the traversals contribute their declared structural/architectural weights, not the
  minimum fallback, so degrade/stale thresholds fire when the declared tier model says they should

### Requirement: StructuralDiffReadsOldContentAtTheMergeBase

The system SHALL read a structural diff's OLD file content from the same git point its
changed-file list is scoped to: for the working-tree comparison, the merge-base of the resolved
base ref and HEAD; for an explicit two-ref comparison, the merge-base of the resolved base ref and
the head ref (with three-dot file-list semantics). When no common ancestor exists, the system
SHALL fall back to the resolved ref's tip, mirroring the file-list fallback. Every downstream
consumer of the old snapshot — signature changes, stale callers, and the realized write-footprint
used for footprint-escape detection — SHALL therefore attribute only branch-side edits to the
change, never drift the base branch accrued after the branch point. A snapshot whose graph build
fails SHALL be disclosed as a parse-failure boundary in the response, never silently compared as
an empty graph.

#### Scenario: An advanced base does not misattribute main-side edits

- **GIVEN** a branch whose base ref has advanced past the branch point
- **AND** a file changed on both the branch and the base since the branch point
- **WHEN** `structural_diff` runs the working-tree comparison
- **THEN** the delta contains only branch-side changes
- **AND** a function added on the base after the branch point is not reported as removed

#### Scenario: Footprint-escape findings rest on the branch's own writes

- **GIVEN** the same advanced-base repository and an opt-in `declaredFootprint`
- **WHEN** `structural_diff` computes the realized write-footprint
- **THEN** base-side edits produce no out-of-scope-write or removed-symbol escape
- **AND** no footprint-escape governance finding is emitted for them

#### Scenario: The explicit two-ref path uses merge-base semantics

- **GIVEN** `structural_diff` called with a `baseRef` whose tip is ahead of the `headRef` branch point
- **WHEN** the two-ref comparison runs
- **THEN** files changed only on the base side are excluded from the delta
- **AND** old content is read at the merge-base of the two refs

#### Scenario: A snapshot build crash is a disclosed boundary

- **GIVEN** a changed file whose snapshot graph build throws
- **WHEN** `structural_diff` returns
- **THEN** the response names the failed snapshot in its soundness caveats
- **AND** the delta is not presented as an authoritative all-added or all-removed comparison

### Requirement: RegisteredRepoFreshnessIsBaselined

A federation registry entry whose stored fingerprint is empty (a repo registered before its first
`openlore analyze`) SHALL NOT be reported as plain `indexed`: until a fingerprint baseline exists,
its state SHALL be an explicit `unbaselined` disclosure stating that staleness cannot yet be
assessed, with remediation. When a federation status or consult path observes a live index
fingerprint for such an entry, it SHALL adopt that fingerprint as the stored baseline (persisted
through the existing atomic registry write), so that subsequent drift is detected as `stale`. The
staleness verdicts for entries that already carry a baseline SHALL be unchanged. No entry SHALL be
able to report `indexed` indefinitely while its index drifts.

#### Scenario: A pre-analyze registration is disclosed, then baselined

- **GIVEN** a repo registered into the federation before its first `openlore analyze` (stored
  fingerprint empty)
- **WHEN** the repo's index is later built and `federation_status` runs
- **THEN** the entry is reported `unbaselined` (or the live hash is adopted in the same call and
  the adoption disclosed) — never plain `indexed` with an empty baseline
- **AND** after adoption, a subsequent index change is reported `stale`

#### Scenario: Adoption requires a live index

- **GIVEN** an empty-fingerprint entry whose repo has no built index
- **WHEN** a status path evaluates it
- **THEN** the state remains `unindexed` and no baseline is written

#### Scenario: spec_store_status inherits the honest state

- **GIVEN** a spec-store target bound to an unbaselined federation entry
- **WHEN** `spec_store_status` resolves the target
- **THEN** the target's status discloses the unbaselined condition rather than implying a
  freshness-checked `indexed` state

### Requirement: FederationStatusDegradesToConclusion

`federation_status` SHALL degrade an unreadable or malformed federation registry
(`.openlore/federation.json`) to a conclusion-shaped result — naming the file, the parse or shape
error, and the remediation — rather than propagating a raw exception to the transport. The
degradation SHALL match the shape its sibling `spec_store_status` already returns for the
identical failure (`registry-unreadable`).

#### Scenario: A corrupt registry yields a finding, not a throw

- **GIVEN** a `.openlore/federation.json` containing invalid JSON or an unexpected shape
- **WHEN** `federation_status` is called
- **THEN** the tool returns a conclusion identifying the registry as unreadable, with the file
  path and a remediation step (fix or delete the file)
- **AND** no raw exception reaches the MCP transport

### Requirement: BackgroundConsolidationFailsClosed

A background process spawned by a long-lived MCP handler (e.g. the decision consolidator fired by
`record_decision`) SHALL never be able to crash the host server: every spawn SHALL register an
error listener, and a spawn failure (ENOENT, EACCES, or any pre-exec error) SHALL be contained and
reported. The tool response SHALL reflect the actual spawn outcome — a handler SHALL NOT claim
background work is running when the spawn failed; a failed spawn SHALL be disclosed together with
the manual recovery command. Concurrent spawn requests SHALL be coalesced against the existing
consolidation lock (reused as the in-flight sentinel — no new locking mechanism): while a run is
in flight no additional consolidator is spawned, and the response discloses that the work was
coalesced. The primary write (the recorded decision) SHALL commit independently of the background
spawn's outcome.

The consolidator SHALL launch Node with OpenLore's installation-relative CLI or its own
source checkout's build. If neither exists, it SHALL fail without trying a bare OpenLore command.

#### Scenario: The consolidator binary is missing

- **GIVEN** OpenLore's installation-relative CLI and source checkout build are unavailable
- **WHEN** `record_decision` attempts background consolidation
- **THEN** the MCP server process survives (no uncaught exception)
- **AND** no repository or PATH-resolved OpenLore binary is launched
- **AND** the decision itself is recorded and its id returned
- **AND** the response states consolidation could not be started and names
  `openlore decisions --consolidate` as the recovery step, instead of claiming it is running

#### Scenario: A successful spawn is reported as started

- **GIVEN** a resolvable consolidator binary
- **WHEN** `record_decision` fires the background consolidation and the child emits `spawn`
- **THEN** the response reports consolidation running in the background, as today

#### Scenario: Rapid records coalesce onto one consolidator

- **GIVEN** a consolidation run already in flight (its lock held)
- **WHEN** a second `record_decision` arrives before the run completes
- **THEN** no second consolidator process is spawned
- **AND** the response disclosed that consolidation was coalesced onto the in-flight run

### Requirement: DecisionStatusPromotionIsCasChecked

Every mutation of a decision's status SHALL be committed through the compare-and-swap store update
(`updateDecisionStore`) and verified after commit, following the patch-then-verify shape of
`approve_decision`/`reject_decision`. No handler SHALL promote a decision's status on a
locally-loaded copy of the store and act on that copy outside the CAS path. A promotion whose
post-commit verification shows the decision was concurrently removed or changed SHALL return an
honest error rather than a false success, and SHALL never clobber decisions recorded concurrently.

#### Scenario: sync_decisions promotes an id under CAS

- **GIVEN** a draft decision and a `sync_decisions` call naming its id
- **WHEN** the handler promotes the decision to `approved` before syncing
- **THEN** the promotion is committed via `updateDecisionStore` and re-verified on the committed
  store, not applied to a locally-loaded copy

#### Scenario: A concurrent draft survives a sync

- **GIVEN** a `sync_decisions` call in progress and a `record_decision` committing a new draft
  concurrently
- **WHEN** both operations complete
- **THEN** the new draft is present in the store (the CAS merge re-applied it)
- **AND** the synced decision's status reflects the sync

#### Scenario: A concurrently-removed decision yields an honest error

- **GIVEN** a decision removed between load and promotion
- **WHEN** the promotion's post-commit verification runs
- **THEN** the handler returns an error naming the id, not a success claiming it was synced

### Requirement: DecisionStatusTransitionsAreGuarded

Decision status changes SHALL be governed by an explicit transition table over the existing status
vocabulary (`draft`, `consolidated`, `verified`, `phantom`, `approved`, `rejected`, `synced`). A
handler SHALL NOT change a decision's status without first checking that the transition from its
current status is legal. In particular: a `rejected` decision SHALL NOT be promoted to `approved`
as a side-effect of any other operation — `sync_decisions` with an explicit `id` SHALL refuse the
promotion with an error naming the current status and the required human step; reversing a
rejection SHALL require an explicit `approve_decision` carrying human authorization, and that path
SHALL disclose that a recorded rejection is being reversed. An already-`synced` decision SHALL NOT
be re-promoted. Illegal transitions SHALL leave the store and the spec files unchanged. This
requirement governs which transitions are legal; the compare-and-swap commit discipline for legal
transitions is governed separately (`DecisionStatusPromotionIsCasChecked`,
change `harden-decision-consolidation`).

#### Scenario: sync_decisions cannot resurrect a rejected decision

- **GIVEN** a decision a human rejected via `reject_decision`
- **WHEN** `sync_decisions` is called with that decision's `id`
- **THEN** the handler returns an error naming the decision's `rejected` status and the explicit
  `approve_decision` step required to reverse it
- **AND** the decision's status is unchanged and no spec file is written

#### Scenario: approve_decision discloses a rejection reversal

- **GIVEN** a `rejected` decision with a review note
- **WHEN** `approve_decision` is called with its `id`
- **THEN** the handler refuses (or requires the explicit reversal path per the transition table),
  surfacing the prior rejection and its note so the agent presents the reversal to the human
  rather than silently overriding a recorded verdict

#### Scenario: The legal lifecycle is unchanged

- **GIVEN** a `verified` decision
- **WHEN** a human approves it via `approve_decision` and it is then synced via `sync_decisions`
- **THEN** the decision moves `verified → approved → synced` exactly as before, with no new
  friction on legal transitions

### Requirement: StalenessTriggersBackgroundRepair

Every read-path staleness signal that yields a verdict — integrity `mismatched`, a stale
region above threshold, a schema reset, or analysis age beyond the doctor warning threshold
— SHALL additionally trigger the shared at-most-once background repair service (the
generalized cold-start bootstrap: non-blocking, never-throw, opt-out via
`OPENLORE_NO_AUTO_ANALYZE` / `autoInit: false`). A repair that completes and still observes
its trigger SHALL disclose and stop, never loop. Detection and disclosure are unchanged;
repair is additive.

Age alone SHALL NOT make an index stale. An analysis past the age threshold SHALL first be
compared with its source by content fingerprint; when the source is unchanged, the index is
current — no repair starts and no answer is disclosed as served from a stale index — and that
verification SHALL hold for one age window. A full analysis SHALL record the content hash of
every file it read, so the content-hash-first freshness check has a baseline and a file whose
mtime changed without its bytes changing (a checkout, pull or new worktree) is not reported
behind the working tree. A file larger than the freshness scan reads SHALL keep the mtime
fallback rather than a hash the read path can never confirm. The content check SHALL run only
where a repair could follow it, SHALL record a changed result as well as an unchanged one, and
SHALL use the same fingerprint configuration that `analyze` records.

#### Scenario: A stale index heals itself behind an honest answer

- **GIVEN** a repo whose index attestation reconciles to `mismatched`
- **WHEN** any graph-dependent tool is called
- **THEN** the response is served with the existing staleness verdict plus a
  "background refresh started" note, exactly one background `analyze` starts, and a later
  call after it completes serves fresh results with no verdict

#### Scenario: An old index over unchanged code is current

- **GIVEN** an analysis older than the age threshold whose source files are byte-identical to
  what it was built from, though their mtimes are newer
- **WHEN** any graph-dependent tool is called
- **THEN** the response carries no repair marker and no stale-file note, and no rebuild starts

#### Scenario: Repair never blocks or lies

- **GIVEN** a background repair in flight
- **WHEN** further tool calls arrive
- **THEN** each returns without waiting on the rebuild and none presents the in-repair
  index as fresh

### Requirement: ReadyOrHonestFirstUse

A tool invoked against a directory with no index SHALL self-bootstrap the analysis in the
background and answer with a machine-readable not-ready shape (never stdout noise on stdio).
The not-ready/staleness conclusion SHALL additionally distinguish *repairing* from *absent*
and *stale*: when the background repair service has been triggered for the queried
directory, the conclusion carries the repair-in-progress marker and its trigger reason, so
an agent can decide to proceed on the disclosed-stale answer or retry.

#### Scenario: Absent vs stale vs repairing are distinguishable

- **GIVEN** three repos: no index, a stale index with repair running, and a fresh index
- **WHEN** the same tool is called against each
- **THEN** the responses respectively carry `reason: index-absent`, the staleness verdict
  with a repair-in-progress marker and reason, and no freshness caveat at all

### Requirement: AnUnservableIndexNamesWhyRatherThanReportingAbsence

A tool that cannot serve an index SHALL report WHY in the same machine-readable not-ready
shape and the same `reason` taxonomy as `ReadyOrHonestFirstUse` — never a second, parallel
vocabulary — and SHALL NOT report a present-but-refused index as an absent one. Beyond
`index-absent` and `graph-unavailable`, the taxonomy SHALL distinguish at least: an artifact
the reader refused as not a regular file, a generation manifest present and refused, a
publish currently in flight, and artifacts that no longer match their published generation.

The verdict SHALL be derived from what was OBSERVED, not from what a path-following read
would infer:

- The artifact's kind SHALL be determined without following links, because the production
  reader refuses a symlinked artifact outright. A symlinked or dangling-symlinked artifact is
  therefore refused, never reported as a generation mismatch or as an absent index.
- The deliberate in-flight-publish manifest sentinel — the well-formed
  `{version, state:'publishing'}` a writer commits before its first artifact replacement, for
  which the manifest reader answers "unavailable" BY DESIGN — SHALL be reported as a transient
  publish in progress whose remedy is to retry, never as a damaged publish.
- An artifact/generation mismatch SHALL NOT be asserted as a lost publish while a writer is
  observed inside the artifact-write critical section, because a writer rewrites artifacts in
  place and publishes the manifest last, making a mismatch the EXPECTED state for the duration
  of any concurrent write. The incident claim SHALL be conditional on no such writer being
  observed.

#### Scenario: A refused symlinked artifact is not reported as a mismatch or as absence

- **GIVEN** an analysis whose `llm-context.json` is a symbolic link, whether to a valid
  generation-matching artifact or to nothing at all
- **WHEN** a tool that cannot serve it reports why
- **THEN** the verdict names the artifact as not a regular file, and is neither
  `index-absent` nor `index-generation-mismatch`

#### Scenario: A publish in flight is transient, not damage

- **GIVEN** a writer that has committed the in-flight-publish manifest sentinel and not yet
  published the new generation
- **WHEN** a tool that cannot serve the index reports why
- **THEN** the verdict names a publish in progress, its remedy is to retry rather than to
  rebuild, and it does not claim the publish is damaged

#### Scenario: A mismatch is an incident only when no writer is running

- **GIVEN** two repositories with byte-identical rewritten-but-unrepublished artifacts, one
  with the artifact-write lock held by a live writer and one with no writer at all
- **WHEN** each reports why the index is unservable
- **THEN** the first names the expected mid-write window and asks the caller to retry, and
  only the second claims a publish was lost

### Requirement: PriorChurnIsMeasuredBeforeTheBriefedRange

The system SHALL compute `briefing_since`'s prior-churn evidence — `priorChurn`, its
`volatilityLevel`, and the `historyAvailable` predicate that gates the `surprising-change` tier —
exclusively over commits at or before the briefing's resolved base ref, never over commits inside
the briefed range itself. A symbol's significance within the briefed range SHALL NOT be able to
demote its own surprise tier.

#### Scenario: A dormant hub hammered in the briefed range is surprising

- **GIVEN** a hub whose file was untouched for hundreds of commits before the base ref
- **AND** many commits touching it within the briefed range
- **WHEN** `briefing_since` ranks the change set
- **THEN** the symbol's prior churn reflects only pre-base commits
- **AND** the `surprising-change` tier is assigned

#### Scenario: A history that is entirely the briefed range has no "before"

- **GIVEN** a repository whose full commit history lies within the briefed range
- **WHEN** `briefing_since` evaluates history availability
- **THEN** `historyAvailable` is false
- **AND** the surprise label is withheld with the shallow-history receipt

#### Scenario: Other churn consumers are unchanged

- **GIVEN** a caller of the change-coupling miner that supplies no start ref
- **WHEN** churn is mined
- **THEN** the result is identical to the pre-change behavior

### Requirement: SurpriseIsWithheldPerFileWhenAFileHasNoBefore

The `surprising-change` tier asserts "a hub whose file rarely changed before". The system SHALL
withhold that label from any symbol whose file is reported ADDED (or renamed into its path) in the
briefed range and carries no pre-base churn at that path: such a file did not exist before, so the
premise is vacuous rather than true, and its zero prior churn SHALL NOT be read as stability. The
symbol SHALL still be briefed, one tier lower, on its structural labels alone, and the withholding
SHALL be stated on the entry and counted in a `withholding` receipt.

#### Scenario: A high-fan-in symbol in a brand-new file is not surprising

- **GIVEN** a changed file git reports as added since the base ref, with no pre-base churn
- **AND** a high-fan-in symbol in it
- **WHEN** `briefing_since` ranks the change set
- **THEN** the symbol is not tiered `surprising-change`
- **AND** it is still briefed at its structural tier with the withheld label and its reason

#### Scenario: A long-lived, rarely-changed file keeps the label

- **GIVEN** a hub in a file present at the base ref with low pre-base churn
- **WHEN** `briefing_since` ranks the change set
- **THEN** the symbol is tiered `surprising-change` with no withheld label

#### Scenario: Absent from the churn window is not absent from history

- **GIVEN** a modified file with no entry in the scanned churn window
- **WHEN** `briefing_since` ranks the change set
- **THEN** the label is kept, because the file existed and was simply never touched

#### Scenario: A re-added path with real pre-base history keeps the label

- **GIVEN** a file added in the briefed range whose path carries pre-base churn
- **WHEN** `briefing_since` ranks the change set
- **THEN** the label is kept, because its "before" is real

### Requirement: HubTiersAreWithheldFromFunctionLocalHelpers

The `surprising-change`, `hub-change` and `chokepoint-change` tiers all assert the symbol is a
repository hub. The system SHALL withhold them from a changed symbol that is lexically nested
inside another indexed function in the same file and every one of whose callers lies inside that
enclosing function: its fan-in is internal to one body, so the significance belongs to the
enclosing symbol. The symbol SHALL rank `ordinary-change`, SHALL retain its graph labels and
fan-in as disclosed evidence, and the withholding SHALL name the enclosing symbol. A nested
function with any caller outside its enclosing function, or with no caller, SHALL be unaffected.

#### Scenario: A one-line nested helper is not the headline

- **GIVEN** a nested arrow function with high fan-in, called only from its enclosing parser
- **WHEN** `briefing_since` ranks the change set
- **THEN** it is tiered `ordinary-change` with its hub label and fan-in reported as evidence
- **AND** the withheld tier names the enclosing function

#### Scenario: A nested function called from outside keeps its tier

- **GIVEN** a nested function with a caller outside its enclosing function
- **WHEN** `briefing_since` ranks the change set
- **THEN** its hub-derived tier is assigned unchanged

### Requirement: BriefingSinceDoesNotComputeTheCoOccurrenceMap

`briefing_since` reads only the change-coupling miner's per-file churn and scan stats. It SHALL
request the miner's churn-only mode so the O(files²)-per-commit co-occurrence pass is not computed
and discarded. The miner SHALL keep the co-occurrence map as its default so the analyze-time
snapshot that `get_change_coupling` serves is unchanged, SHALL return byte-identical churn and scan
stats in either mode, and SHALL report which mode ran rather than letting an opted-out empty map
read as an absence of co-change.

#### Scenario: The cheap path performs no pair operations

- **GIVEN** a history whose commits each touch many files
- **WHEN** the miner is called in churn-only mode
- **THEN** its co-occurrence pair operation count is zero and the coupling map is empty
- **AND** the mode is reported so the emptiness is not read as evidence

#### Scenario: The default still computes the map

- **GIVEN** the same history
- **WHEN** the miner is called with no mode option
- **THEN** the co-occurrence map is computed as before

#### Scenario: The opt-out changes no answer

- **GIVEN** the same history mined in both modes
- **WHEN** the churn maps and scan stats are compared
- **THEN** they are identical

### Requirement: BriefingCapabilityClaimsAreCurrent

The system SHALL NOT embed in any tool response a claim that a shipped capability does not exist.
`blast_radius`'s federation block SHALL either evaluate cross-repo impact by forwarding the
opt-in federation scope to its composed test selection, or state truthfully that this tool does
not evaluate it and name the tool that does — never that the capability is "not yet shipped".

#### Scenario: The default-surface briefing tells the truth about federation

- **GIVEN** `blast_radius` on the default preset
- **WHEN** the briefing is returned
- **THEN** its federation block contains no claim that multi-repo federation is unshipped
- **AND** it either carries an evaluated result or names `select_tests` with `federation: true`

#### Scenario: Forwarded federation reaches the composed selection

- **GIVEN** the implementation forwards a federation option
- **WHEN** `blast_radius` is called with federation opted in
- **THEN** the composed test selection runs with the federation scope
- **AND** the briefing carries its cross-repo result and coverage disclosures

### Requirement: RecordedDecisionsDeclareContentOrigin

The `record_decision` handler SHALL mark agent-authored drafts as `agent-recorded`, and
decision-list responses SHALL expose the explicit origin for every pending decision.

#### Scenario: Agent-recorded text is distinguishable from LLM text

- **GIVEN** an agent records an architectural decision through MCP
- **WHEN** a reviewer lists the pending decisions
- **THEN** the decision reports `agent-recorded` rather than an absent or inferred origin

### Requirement: EmptyOrientationsExplainThemselves

An `orient` result with no relevant functions SHALL carry a deterministic empty-result
disclosure: the identifier-shaped query tokens that matched nothing in the corpus, and, for each,
any indexed identifier token that shares a prefix or substring relation with the missed token
(either token may contain the other), as a "near token" receipt. The lookup SHALL be bounded over
the existing corpus vocabulary and use no model or new index. The disclosure SHALL state facts
about the miss, never guess an answer.

#### Scenario: A morphological miss names its near token

- **GIVEN** a keyword-mode index whose only matching identifier is `greet`
- **WHEN** `orient` runs for the task "change the greeting"
- **THEN** the empty payload discloses that `greeting` matched nothing and that `greet` is an
  indexed near token

#### Scenario: A genuinely foreign query discloses the miss without a near token

- **GIVEN** the same index
- **WHEN** `orient` runs for "kubernetes ingress rules"
- **THEN** the payload discloses the missed tokens and contains no fabricated near token

### Requirement: NextStepsAreConditionedOnResultShape

The `nextSteps` (and equivalent guidance fields) of an orientation SHALL be conditioned on the
result's shape. An empty briefing SHALL suggest actions appropriate to a miss — an identifier-
style `search_code`, `get_map`, and the near-token receipt when present — and SHALL NOT carry
implement-then-verify workflow steps that presuppose results. A populated briefing keeps the
existing guidance.

#### Scenario: An empty briefing does not advise recording decisions

- **GIVEN** an orient call that matches nothing
- **WHEN** the payload is served
- **THEN** `nextSteps` contains miss-appropriate suggestions and does not contain the
  record_decision / check_spec_drift boilerplate

### Requirement: UserFacingFunctionCountsAgree

Every user-facing count of indexed functions (the analyze/install epilogue's "Function index
built (N functions)") SHALL agree with the call-graph function count for the same analysis, or
SHALL state exactly what else it includes. Two counts of the same population in one output SHALL
NOT silently differ.

#### Scenario: The epilogue counts match

- **GIVEN** a repository whose call graph contains 5 functions
- **WHEN** install's index build completes
- **THEN** the function-index message reports 5, or explicitly names the additional entries it
  counted

### Requirement: ConclusionsDiscloseWhenTheIndexIsBehindTheWorkingTree

Before serving, the cold-navigation conclusion handlers `orient`, `search_code`, `get_subgraph`,
and `blast_radius` SHALL compare the bounded set of source files cited by their final payload —
and only those files — against the analysis artifact's recorded baseline (modification time
first, content hash to confirm, reusing the span-locator's dual-baseline mechanic through a
shared helper). When any checked file has changed since the baseline, the payload SHALL carry a
factual staleness note naming the changed files and stating that results may omit recent edits.
If a payload contains more citations than the bounded check can inspect, it SHALL instead carry
an explicit unchecked-citations boundary and SHALL NOT imply the omitted citations are current.
The conclusion SHALL still be served (fail-open); the check SHALL NOT scan beyond the cited
files; a repository where every cited file was checked and matches the baseline SHALL produce
no note and no per-call cost beyond the bounded stat/hash of cited files.

#### Scenario: A cold-started server serves a stale graph with disclosure

- **GIVEN** a repository analyzed at commit X, then edited on disk (a new function appended to
  `src/payments.ts`) with no re-analyze
- **WHEN** a freshly started MCP server receives `orient` for a task matching that file
- **THEN** the payload includes a staleness note naming `src/payments.ts`, and the structural
  results are otherwise served as today

#### Scenario: A fresh index stays silent

- **GIVEN** a repository whose working tree matches the analysis baseline
- **WHEN** any of the four cold-navigation conclusion tools runs
- **THEN** no staleness note appears in the payload

### Requirement: DetectedColdStalenessFeedsTheRepairPathWhereOneIsWired

When a read-time staleness detection occurs in a host that has a repair path (an in-process
watcher under `--watch-auto`, or a serve daemon), the changed files SHALL be handed to the
existing stale-region/self-rebuild machinery, and the staleness note SHALL state that repair has
been scheduled. In a host with no repair path (a one-shot CLI invocation), the note SHALL
disclose only; it SHALL NOT spawn analysis work from a read.

#### Scenario: Watcher-hosted detection schedules repair

- **GIVEN** the cold-started server above running with `--watch-auto`
- **WHEN** the stale read is detected
- **THEN** the note states repair is scheduled, and a subsequent orient after convergence
  reflects the edit with no staleness note

### Requirement: DaemonServesOnlyItsServedRoot

The HTTP daemon SHALL confine tool requests to the root it was started for: a request whose
resolved directory is not the served root is rejected with an error naming the served root and
the remedy (start a daemon for that root), before any context is parsed or store handle opened.
Consequently the daemon's per-directory caches (parsed context, open EdgeStore handles,
schema-reset flags) hold entries only for the served root and cannot be grown without bound by
client-supplied directories. Confinement is chosen over an eviction policy because clients
discover a daemon through that root's descriptor — cross-root requests indicate misuse or probing
— and because it removes both the resource-growth and the trust hazard with no new tuning
constant. The in-process (non-daemon) MCP server path is unchanged. Telemetry emitted by handlers
SHALL relativize absolute filesystem paths in error/module fields (project-relative, or `~` for
home) — telemetry remains opt-in and is never transmitted off the machine.

#### Scenario: A foreign directory is rejected, not cached

- **GIVEN** a daemon serving root `R` and a local client naming directory `Q` outside `R`
- **WHEN** the request is handled
- **THEN** it is rejected with an error naming `R` and how to serve `Q`, and no context cache
  entry or store handle for `Q` is created

#### Scenario: The daemon's memory does not grow with hostile directory churn

- **GIVEN** a long-lived daemon receiving requests naming many distinct existing directories
- **WHEN** the requests are processed
- **THEN** the context cache and open-handle count remain bounded to the served root

#### Scenario: Telemetry error fields carry no absolute paths

- **GIVEN** a tool error whose message embeds an absolute path under the user's home
- **WHEN** the telemetry event is written
- **THEN** the recorded field is relativized (project-relative or `~`-prefixed), and credentials
  redaction continues to apply

### Requirement: SearchDisclosesDegradedVectorIndex

The `search_code` and `suggest_insertion_points` handlers SHALL include an optional
`indexDegraded` string when the vector index records, or the live process observes, an incremental
update whose add and rollback both failed. The disclosure SHALL use the remediation
`Index degraded — re-run "openlore analyze".` and SHALL remain present on normal and literal-text
fallback results until a successful full rebuild establishes a healthy index. Healthy responses
SHALL omit the field.

#### Scenario: Search result carries persisted degradation

- **GIVEN** an incremental vector-index update whose add and rollback both failed
- **WHEN** `search_code` or `suggest_insertion_points` serves a result
- **THEN** the response includes `indexDegraded` with the full-rebuild remediation

#### Scenario: Literal fallback does not hide degradation

- **GIVEN** a degraded vector index and a symbol query with no symbol matches
- **WHEN** `search_code` returns literal-text fallback matches
- **THEN** the fallback response still includes `indexDegraded`

#### Scenario: Healthy search omits the warning

- **GIVEN** a successful full vector-index rebuild with no degraded marker
- **WHEN** either search handler serves a result
- **THEN** the response omits `indexDegraded`

### Requirement: SeedTestCoverageIsIdentityKeyed

The system SHALL decide whether a changed seed symbol has a reaching test by the identity of the
nodes the backward walk actually reached (node id, or at minimum file plus name), never by bare
name membership in any selected test's path. A seed with no reaching test SHALL always receive
the same-file sibling fallback and its low-confidence disclosure caveat, even when another symbol
of the same name elsewhere in the graph is reached by tests.

#### Scenario: A same-named function elsewhere does not shadow an untested seed

- **GIVEN** two functions named `render` in different files, where tests reach only the first
- **WHEN** `select_tests` runs with the second file's `render` as a changed seed
- **THEN** the seed is treated as having no reaching test
- **AND** its same-file sibling tests are selected at low confidence with the fallback caveat

#### Scenario: A genuinely covered seed does not trigger the fallback

- **GIVEN** a seed that the backward walk reaches from at least one test
- **WHEN** the fallback predicate is evaluated
- **THEN** the same-file fallback does not fire for that seed

### Requirement: TestSelectionBoundsAreDisclosed

The system SHALL disclose every bound that narrowed or widened a test selection. When the
backward reachability walk stops at its depth cap while its frontier is non-empty, the response
SHALL carry a truncation receipt naming the depth, and any "may be genuinely untested" conclusion
SHALL be qualified by it. When a changed-symbol seed resolved via the substring fallback rather
than an exact name match, the response SHALL carry the same widening caveat its sibling
`report_coverage_gaps` emits, naming a bounded sample of the widened symbols and pointing to the
complete seed list. Empty changed-symbol names MUST be rejected rather than widening to every
production symbol. Composed consumers (such as
`blast_radius`) SHALL surface these receipts unmodified.

#### Scenario: Truncated reachability carries a receipt

- **GIVEN** a test whose only path to the changed seed exceeds the depth cap
- **WHEN** `select_tests` returns
- **THEN** the response includes a truncation field naming the cap depth
- **AND** the untested-seed caveat is qualified by the truncation

#### Scenario: An exhausted walk carries no truncation receipt

- **GIVEN** a backward walk whose frontier empties before the depth cap
- **WHEN** `select_tests` returns
- **THEN** no truncation receipt is present

#### Scenario: Substring seed widening is disclosed

- **GIVEN** a short changed-symbol name that matches no function exactly
- **WHEN** the seed set is resolved by the substring fallback
- **THEN** the response caveats that the symbol scope may have widened, naming the symbols

#### Scenario: Receipts survive composition

- **GIVEN** `blast_radius` composing a truncated or substring-widened selection
- **WHEN** the briefing is assembled
- **THEN** the truncation and widening receipts appear in the briefing's test section

#### Scenario: Empty symbols do not widen to the whole graph

- **GIVEN** a changed-symbol list containing an empty name
- **WHEN** test selection resolves the requested scope
- **THEN** the request is rejected with an actionable error instead of selecting every symbol

### Requirement: InFlightAssessmentFailuresAreDisclosed

The system SHALL represent every in-flight change it enumerated but could not structurally assess
as a clearly-labeled not-assessed node — for branches exactly as for pull requests — naming the
failed operation (merge-base, tip resolution, or diff) in the node's detail. An in-flight change
SHALL never be silently omitted from the map because a git or gh invocation failed. When the base
ref for a repository could not be verified, the map SHALL carry a caveat naming that base rather
than letting every dependent merge-base fail silently; when pull-request enumeration hits its
listing limit, the map SHALL disclose possible truncation.
When a fetched diff exceeds the bounded per-change file budget, the change SHALL remain visible as
not assessed with reason `assessment-capped`, naming both the observed file count and the cap.

#### Scenario: A branch whose merge-base fails is not assessed, not absent

- **GIVEN** a local branch for which `git merge-base` fails (e.g. a shallow clone)
- **WHEN** `map_in_flight_conflicts` runs
- **THEN** the branch appears as a not-assessed node with reason `diff-unfetchable`
- **AND** the detail names the failed git operation

#### Scenario: A CI gate cannot pass on silently missing branches

- **GIVEN** a repository where every branch's diff is unfetchable
- **WHEN** a caller gates on `cross-actor-conflict` findings
- **THEN** the map reports the branches as not assessed rather than reporting "no conflicts"

#### Scenario: An unverifiable base ref is a caveat, not a silent wipeout

- **GIVEN** a base ref that does not resolve in the assessed repository
- **WHEN** the map is built
- **THEN** a caveat names the unverifiable base
- **AND** branches are not dropped without their own not-assessed nodes

#### Scenario: PR enumeration truncation is disclosed

- **GIVEN** a repository with more open pull requests than the enumeration limit
- **WHEN** pull requests are enumerated
- **THEN** the map carries a caveat that the open-PR list may be truncated

#### Scenario: An oversized diff is not partially cleared

- **GIVEN** an in-flight change whose diff exceeds the per-change file assessment cap
- **WHEN** the interference map is built
- **THEN** the change appears as not assessed with reason `assessment-capped`
- **AND** the detail names the observed file count and the cap

### Requirement: ReadOnlyOverlapIsNotAConflict

The system SHALL NOT classify two footprints as a WAR hazard when their write-sets share no file:
pure read-intersection between two changes is not a data hazard and SHALL never contribute to the
map's conflict count nor render a message implying the changes touch the same file. WAR SHALL be
reserved for write-sets touching the same file at disjoint symbols. If read-only overlap is
surfaced at all, it SHALL be a distinct lowest-tier advisory whose message states that both
changes read the shared symbols and that no write conflict exists.

#### Scenario: Disjoint writers sharing a read are not a WAR pair

- **GIVEN** two changes with disjoint write-sets whose read closures share one symbol
- **WHEN** the hazard between them is classified
- **THEN** the verdict is not WAR
- **AND** the pair does not increment the map's conflict count

#### Scenario: Same-file disjoint-symbol writes remain WAR

- **GIVEN** two changes that write different symbols in the same file
- **WHEN** the hazard is classified
- **THEN** the verdict is WAR with the shared file as witness

### Requirement: ConclusionsCarrySpanEvidence

Symbol-level conclusion entries SHALL carry the span evidence the graph already stores:
`search_code` symbol hits and `orient` function entries SHALL include the symbol's start line,
joined by canonical symbol id. `analyze_impact` SHALL select affected entries by canonical order
within a global response cap and include a `callSites` collection containing every stored
call-site line on qualifying shortest-frontier edges that place each selected entry at its
reported depth. A top-level `callSiteEvidenceReceipt` SHALL disclose the eligible, returned, and
omitted entry counts and whether the global cap truncated evidence. Every non-terminal `trace_execution_path` step SHALL
include a `callsNext` collection containing every stored call-site line on parallel edges from
that step's symbol to the next symbol. Each receipt SHALL identify its caller so distinct
same-file, same-line edges remain distinguishable. These collections SHALL be deterministically ordered,
SHALL deduplicate identical receipts, and SHALL be response- and computation-bounded. The receipt
SHALL expose `returned`, exact `total` when complete or bounded `totalAtLeast` when truncated,
and `truncated`; it MUST NOT retain unbounded uniqueness state merely to compute an exact total. Surfaced lines SHALL come
from stored structural facts only — never inferred or approximated. A missing stored line SHALL
remain absent, and stale-index line freshness SHALL be disclosed using the established
content-hash-first, artifact-mtime-fallback dual-baseline verdict rather than presented as current.

#### Scenario: A trace names the exact call sites

- **GIVEN** a `trace_execution_path` result from A to C via B and two stored parallel A→B call
  edges at distinct lines
- **WHEN** the path is returned
- **THEN** A's `callsNext` contains both stored lines in deterministic order, B's `callsNext`
  contains every stored B→C line, and C has no `callsNext`

#### Scenario: Impact preserves every shortest-frontier receipt

- **GIVEN** an affected symbol within the global evidence cap is reached at the same shortest depth from two prior-depth callers
- **WHEN** `analyze_impact` returns that affected entry
- **THEN** its `callSites` contains every stored qualifying edge receipt from both callers rather
  than one arbitrarily selected line

#### Scenario: Lines are facts, not guesses

- **GIVEN** an edge whose call-site line was not captured at extraction
- **WHEN** its step is returned
- **THEN** no receipt is fabricated for that edge — the line is never estimated from the
  callee's span or any other heuristic

### Requirement: SliceFocusDisclosesPrecisionAndScope

`get_function_body` SHALL accept optional focused reads using `focus` plus an explicit
`focusKind: variable | callee`. A successful focused response SHALL omit the full `body` and
SHALL return bounded, deterministically ordered stored line receipts with source text and an
explicit completeness/truncation receipt. A `variable` focus SHALL return persisted direct
definition/use evidence for the same display spelling within the selected function, with roles
and the stored `dataFlowPrecision: exact | may`; the response SHALL disclose that variable
spellings are not scope-qualified, and `may` SHALL never be collapsed into `exact`. A `callee`
focus SHALL return every stored parallel call-site receipt whose raw callee name matches, with
the edge's stored `callConfidence`; it SHALL NOT fabricate a data-flow precision label for call
evidence. Calls that omit `focus` and `focusKind` SHALL preserve the legacy response byte-for-byte.

A variable focus outside CFG-overlay language support or without a usable overlay SHALL return
the legacy whole body with a machine-readable `sliceUnavailable` reason. An unknown focus SHALL
return a typed not-found result with bounded candidates. An ambiguous symbol, stale or mixed
analysis generation, unreadable source, or stored line outside the selected symbol span SHALL
fail closed with a machine-readable refusal and no focused body. Symbol resolution, freshness,
and line evidence SHALL come from one cached analysis generation.

#### Scenario: A focused read costs the slice, not the body

- **GIVEN** a 300-line function and `focusKind: variable` for a spelling with 6 persisted direct
  definition/use evidence lines
- **WHEN** `get_function_body` runs with that focus
- **THEN** the response contains those 6 lines with their source text, roles, and unchanged
  `dataFlowPrecision` values, an explicit completeness receipt, and no `body`

#### Scenario: Callee focus does not invent data-flow precision

- **GIVEN** a function with two stored call edges whose raw callee name matches the requested
  `focusKind: callee`
- **WHEN** `get_function_body` runs with that focus
- **THEN** both line receipts carry their stored `callConfidence`, neither carries
  `dataFlowPrecision`, and the response contains no full `body`

#### Scenario: An unsupported language degrades honestly

- **GIVEN** a variable-focus request on a symbol in a language outside the CFG overlay's
  supported set
- **WHEN** the tool responds
- **THEN** it returns the whole span plus an explicit `sliceUnavailable` reason naming the
  language boundary — never a partial slice and never a silent full body that implies slicing
  was applied

#### Scenario: Stale focused coordinates fail closed

- **GIVEN** the selected source file no longer matches the cached generation's content hash or
  artifact-mtime fallback
- **WHEN** a focused read is requested
- **THEN** the tool returns a machine-readable stale refusal with no slice and no body derived
  from the stale indexed span

#### Scenario: Legacy full-body calls do not change

- **GIVEN** a caller omits both `focus` and `focusKind`
- **WHEN** `get_function_body` runs through the indexed or line-scan path
- **THEN** its response is byte-for-byte identical to the response before focused reads existed

### Requirement: EnforcementBaselineRatchet

The enforcement policy SHALL support a fourth categorical class, `frozen`, alongside
`blocking | advisory | off`. An ordinary, non-hook `openlore enforce` run SHALL explicitly
bootstrap each successfully assessed frozen code into a deterministic, human-readable,
VCS-committable baseline under `.openlore/`; an initialized marker SHALL be retained even when
the code has zero findings. Finding identity SHALL be the stable `code` plus `subject`, with a
source-owned stable discriminator where one subject can produce multiple findings, and SHALL
exclude message text and file:line. Hook and review gates SHALL NOT initialize a missing code.

After initialization, the trusted committed baseline SHALL be shrink-only for that code: a
candidate baseline that adds an identity or removes its initialized marker SHALL fail integrity
checking, while an identity whose finding no longer fires SHALL be removed after a complete
assessment. A hook SHALL require that ratchet edit to be staged; review SHALL evaluate the
committed baseline read-only and direct the operator to run `openlore enforce` for the shrink.
An unavailable, partial, malformed, oversized, or unsafe baseline/assessment SHALL preserve the
existing bytes and fail closed for the affected frozen policy instead of initializing or deleting
entries. Baseline-matched findings SHALL report as frozen; absent findings SHALL block as new;
every gate result SHALL disclose disjoint frozen and new counts. A baseline SHALL be written only
for an explicit frozen mapping. Downgrading to advisory SHALL leave it byte-for-byte unchanged,
and re-upgrading SHALL resume against the same ratchet. No tuning constant is introduced.

#### Scenario: Brownfield adoption blocks only new debt

- **GIVEN** a repository with 312 pre-existing findings for a code the operator maps to `frozen`
- **WHEN** the operator bootstraps with non-hook `openlore enforce`, commits the baseline and
  policy, and a later change introduces 2 findings not in that trusted baseline
- **THEN** bootstrap freezes the 312 without blocking, and the later run blocks on exactly
  the 2, disclosing "312 frozen, 2 new → blocked on the 2"

#### Scenario: The ratchet prevents regressions from returning

- **GIVEN** a frozen finding that a developer fixes
- **WHEN** a complete enforce run removes its baseline line, the update is committed, and a later
  change re-introduces the same finding
- **THEN** the re-introduced finding is absent from the trusted baseline and blocks; adding its
  identity back in the candidate change also fails integrity checking

#### Scenario: An empty snapshot cannot silently re-freeze later debt

- **GIVEN** a frozen code that was bootstrapped with zero findings
- **WHEN** its first finding appears in a later change
- **THEN** the retained initialized marker makes that finding new and the gate blocks

#### Scenario: Incomplete assessment never shrinks trusted debt

- **GIVEN** an initialized frozen code with committed finding identities
- **WHEN** its finding source fails, omits candidates, or reaches a reporting cap
- **THEN** the gate discloses incomplete assessment, preserves the baseline byte-for-byte, and
  does not treat the absent results as fixes

#### Scenario: Moving a frozen violation does not un-freeze it

- **GIVEN** a baselined finding whose subject moves to a different line within its file
- **WHEN** the gate re-runs
- **THEN** the finding still matches its baseline entry (identity is code + subject, not
  file:line) and remains frozen

#### Scenario: Downgrading the policy preserves the frozen record

- **GIVEN** a code mapped `frozen` with a committed baseline
- **WHEN** the operator downgrades the code to `advisory`
- **THEN** the gate stops blocking on that code, the baseline file is left untouched, and a later
  re-upgrade to `frozen` resumes against the ratcheted baseline

### Requirement: EnforcementEligibilityIsDeclaredAndPublishedAsSeparateMeasurements

The system SHALL maintain an eligibility classification for every authoritative decision, with
exactly three states: eligible, meaning the decision's intent reduces to a concrete checkable
repository property; ineligible, which SHALL carry a stated reason; and unclassified, meaning no
judgment has been made. Unclassified SHALL be a valid state, not an error and not a defect.

The system SHALL NOT infer, guess, or bulk-assign an eligibility classification. Classification
SHALL be a declared, reviewable act. An eligible decision carrying no constraints SHALL remain
visible as a coverage gap and SHALL NOT be counted as covered.

Reporting SHALL publish, as four separate measurements that the system SHALL NOT combine into a
single figure: adoption, being the constrained share of all authoritative decisions; coverage,
being the constrained share of eligible decisions; the count of unclassified decisions; and the
count of active rules. Each report SHALL state which measurement is which, so that a reader can
distinguish what is machine-enforced from what is written down.

A decision whose intent is only partly reducible to checkable properties MAY be classified eligible
provided the report states both the enforced boundary and the remainder that still requires human
judgment. The system SHALL NOT present a partially enforced decision as fully enforced.

The classification and the four measurements SHALL be deterministic functions of the corpus and
SHALL be byte-stable across repeated runs over unchanged corpus bytes.

#### Scenario: The four measurements are reported separately

- **GIVEN** a decision corpus containing authoritative decisions in all three eligibility states
- **WHEN** the enforcement report is produced
- **THEN** adoption, coverage, the unclassified count, and the active-rule count each appear as
  their own labelled measurement
- **AND** no single combined enforcement percentage is presented

#### Scenario: Eligibility is never inferred

- **GIVEN** a decision with no declared eligibility classification
- **WHEN** the report is produced
- **THEN** it is counted as unclassified
- **AND** the system does not assign it eligible or ineligible on its behalf

#### Scenario: An eligible decision with no rules stays a visible gap

- **GIVEN** a decision classified eligible that declares no constraints
- **WHEN** coverage is computed
- **THEN** the decision counts toward the eligible denominator and not toward the constrained
  numerator
- **AND** it is listed as a coverage gap

#### Scenario: An ineligible classification states its reason

- **GIVEN** a decision classified ineligible
- **WHEN** the report is produced
- **THEN** the stated reason accompanies the classification
- **AND** a classification without a reason fails validation

#### Scenario: A partially enforceable decision discloses its remainder

- **GIVEN** an eligible decision whose constraints cover only part of its intent
- **WHEN** the report is produced
- **THEN** both the enforced boundary and the human-review remainder are stated
- **AND** the decision is not presented as fully enforced

### Requirement: SearchResultsCarryMatchEvidence

Every result served by `search_code`, `search_specs`, or a search-derived section of `orient` SHALL
carry a non-empty match-evidence structure stating
which field matched, which query terms matched, and the retrieval tier. The matched field SHALL be
drawn from a closed enumeration covering the symbol name, the path, the signature, the
documentation text, the body, and a dense-vector neighbourhood. Matched terms SHALL be reported in
query order in the tokenized form the matcher compared. For a dense-vector match the matched-terms
list SHALL be empty and the field SHALL state that the match was a vector neighbourhood; the system
SHALL NOT fabricate a lexical explanation for a non-lexical match.

The repository-wide aggregate corpus SHALL remain unchanged. Once the scorer selects its bounded
candidate window, it SHALL allocate each candidate's exact aggregate query-term contribution over
the fields of that scored row with the same tokenizer. It SHALL NOT build a second corpus, query the
index again, or compute an alternative ranking, and field attribution SHALL NOT change scores or
candidate order.

The lexical scorer SHALL preserve its aggregate term-frequency score and ordering while attributing
per-field contributions for bounded candidates. The field with the greatest contribution SHALL win; ties SHALL use the
fixed order `symbol`, `path`, `signature`, `doc`, `body`. Code symbols, signatures, documentation,
and bodies SHALL map directly; the language marker and file path that share the scored prefix SHALL
map to `path`. For specs, requirement-title tokens SHALL map to `symbol`, the scored spec/domain
marker to `path`, and requirement prose to `doc`. Canonical IDs and section labels SHALL remain
target/filter metadata and SHALL NOT be presented as lexical matches because the current ranker
does not score them. Literal-line search results SHALL map to `body`. Repeated
matched query tokens SHALL remain repeated and in query order.

The tier SHALL be one of `1` (lexical/BM25), `2` (hybrid fusion), or `3` (dense-only). A hybrid
candidate with a non-zero lexical contribution SHALL name its winning lexical field; a candidate
admitted only by dense retrieval SHALL name the vector field.

The evidence SHALL describe the structural match only. It SHALL NOT carry a relevance judgment,
quality score, confidence value, or any number other than the tier.

The field SHALL be additive: present result keys keep their names, types, and order, and no tool is
added or removed by this requirement. The same evidence object SHALL be emitted by the
command-line and the tool surfaces from one implementation, and a parity check SHALL fail when the
two diverge. Evidence SHALL be deterministic: the same index state and query yield byte-identical
evidence.

#### Scenario: A name-exact hit is distinguishable from a body hit

- **GIVEN** a query whose term matches one result's symbol name and another result's body text
- **WHEN** the results are served
- **THEN** the first result's evidence names the symbol field and the second names the body field
- **AND** each lists the terms that matched

#### Scenario: A vector match says so

- **GIVEN** a result surfaced by dense-vector similarity with no lexical term match
- **WHEN** the result is served
- **THEN** its evidence names the vector field and carries an empty matched-terms list
- **AND** no lexical term is attributed to it

#### Scenario: Evidence agrees with the ranking that produced it

- **GIVEN** any served result set
- **WHEN** the evidence is compared against the matcher's winning field and matched terms
- **THEN** they are equal for every result

#### Scenario: Evidence is not a verdict

- **GIVEN** any served result
- **WHEN** its evidence is inspected
- **THEN** it contains no relevance, quality, or confidence value

#### Scenario: The two faces do not diverge

- **GIVEN** the same query issued through the command-line surface and through the tool surface
- **WHEN** the evidence from each is compared
- **THEN** the two are identical

### Requirement: RetrievalMissesAreExplainedForANamedTarget

The system SHALL provide a diagnostic that, given a query, a search surface, and a discriminated
named target, reports
deterministically why that target did not surface. The reported cause SHALL be drawn from a closed
set distinguishing at minimum: the target is not in the index; the capability is unsupported for
the target's language; no query term matched any field of the target; a filter excluded it, naming
the filter and its value; it ranked below the returned results, naming its rank and the cutoff; and
the result budget truncated it.

The diagnostic SHALL require a named target. Invoking it without one SHALL be a usage error, and
the system SHALL NOT enumerate everything that failed to match.

The target kind SHALL be `symbol`, `file`, or `requirement`. A symbol MAY be scoped by file; an
unscoped ambiguous symbol SHALL return a usage error with bounded candidates. A requirement SHALL
use its canonical id. A target that surfaced SHALL return its 1-based rank and match evidence and
SHALL NOT be assigned a miss cause.

Miss causes SHALL be evaluated in this order: capability unsupported for the resolved target
language; target not indexed; filter exclusion; no matching lexical query term for a target absent
from the candidate trace; rank below the clamped requested limit within that trace; then omission
by the ordinary bounded candidate window. `cutoff` SHALL mean the clamped requested result limit.
`budget-truncated` SHALL name `candidate-window`; presentation token budgets and transport-level
response capping SHALL NOT be diagnosed because they are not observable by this retrieval trace.

The diagnosis SHALL use the same requested-limit matcher candidate window, tokenizer, and filter
path that produced the result set, never a widened or parallel ranking. The diagnostic SHALL explain existing
behavior and SHALL NOT change it: no result matches, ranks, filters, or truncates differently
because the diagnostic exists, and existing search results remain byte-identical apart from the
additive match-evidence field.

The diagnosis SHALL be deterministic and offline: the same index state, query, and target yield the
same cause, with no model, embedding-service call, or network request in the diagnostic path
beyond whatever the ordinary query itself performs.

#### Scenario: A term that matched nothing is named as the cause

- **GIVEN** a target present in the index and a query none of whose terms match any of its fields
- **WHEN** the diagnostic runs for that target
- **THEN** it reports that no query term matched any field of the target

#### Scenario: A filter that excluded the target is named

- **GIVEN** a query carrying a language filter and a target written in a different language
- **WHEN** the diagnostic runs for that target
- **THEN** it reports that a filter excluded the target and names the filter and its value

#### Scenario: An outranked target reports its rank

- **GIVEN** a target that matched the query but placed below the returned results
- **WHEN** the diagnostic runs for that target
- **THEN** it reports that the target was outranked and names its rank and the cutoff

#### Scenario: An unindexed target is not reported as a non-match

- **GIVEN** a target that is absent from the index
- **WHEN** the diagnostic runs for that target
- **THEN** it reports that the target is not indexed
- **AND** it does not report that no term matched

#### Scenario: The diagnostic refuses an open enumeration

- **GIVEN** the diagnostic invoked with a query and no named target
- **WHEN** the request is handled
- **THEN** it returns a usage error
- **AND** no corpus-wide list of non-matches is produced

#### Scenario: Diagnostics do not perturb results

- **GIVEN** a fixed corpus and query set
- **WHEN** search results are captured before and after the diagnostic capability exists
- **THEN** the result sets and their ordering are identical

### Requirement: EditVerdictIsDerivedAtPatchTime

When the watcher patches the graph for an edited file, it SHALL derive a per-edit verdict from
the pre/post facts already in hand: removed-or-renamed symbols with surviving resolved call
sites (`edit-broken-reference`, each caller named `file:line`), provably incompatible call
sites against changed signatures (`edit-arity-mismatch`), imports of names the file no longer
exports (`edit-import-breakage`), and the reaching tests for the edited symbols. The verdict
SHALL be derived after the entire coalesced edit batch has been patched. Reaching tests SHALL
be selected by exact node identity from the retained full-analysis graph, SHALL disclose that
basis, and SHALL become stale when a source or test basis hash changes. Production graph APIs
SHALL NOT be widened with test nodes solely for this feature. The verdict SHALL persist beside
the artifacts keyed to its analysis generation, edit content hash, and fact-basis hashes, and `openlore check-edit`
SHALL serve it as a read — no analysis in the read path. In hook mode, infrastructure failure or
an absent daemon SHALL never block (advisory default; blocking only via `enforcement.policy` on
the registered codes), and with no daemon the command MAY compute a one-file scoped diff
directly, disclosing the slower path.

#### Scenario: A deleted export with live callers becomes a finding within one debounce

- **GIVEN** a daemon-watched repo where an edit deletes an exported function that two other
  files call
- **WHEN** the watcher's patch for that save completes
- **THEN** the persisted verdict contains `edit-broken-reference` naming both call sites
  `file:line`, and `check-edit` returns it without re-parsing anything

#### Scenario: The hook never blocks on infrastructure

- **GIVEN** hook mode with no daemon running and a store that fails to open
- **WHEN** `check-edit --hook` runs
- **THEN** it exits non-blocking with the failure disclosed on stderr — a broken substrate
  never vetoes an edit

### Requirement: EditVerdictNeverGuessesIncompatibility

An `edit-arity-mismatch` finding SHALL be emitted only when incompatibility is provable from
stored facts: argument count below the required (non-defaulted) parameter count, or above the
total parameter count with no variadic/spread/lower-bound marker involved. Default parameters,
variadics, spread arguments, overloads, and out-of-scope languages SHALL produce no finding.
Language scope SHALL be disclosed in the verdict; silence outside the provable set is the
contract — the verdict is a sound lower bound on breakage, never an over-approximation.

#### Scenario: A provable mismatch fires

- **GIVEN** a Python function changed from `def f(a, b)` to `def f(a, b, c)` (no defaults) and
  a stored call site with exact `argCount: 2`
- **WHEN** the verdict derives
- **THEN** `edit-arity-mismatch` names that call site

#### Scenario: A default parameter silences the check

- **GIVEN** the same change but `def f(a, b, c=1)`
- **WHEN** the verdict derives
- **THEN** no arity finding is emitted — compatibility is possible, so the verdict says nothing

### Requirement: ArchitectureRuleVocabulary

The architecture checker SHALL evaluate, in addition to `layers`/`forbidden`/`allowedOnly`, the
declarative rule kinds `required`, `circular`, `reachable`, `orphan`, and `moreUnstable` over the
cross-language dependency graph, with `$1` capture groups usable between a rule's path patterns.
All rules SHALL remain author-declared and totally parsed (malformed entries become warnings).
Every violation SHALL be emitted as a `GovernanceFinding` with a stable code registered in
`FINDING_CODE_REGISTRY`, advisory by default and blocking only via operator `enforcement.policy`.
Instability SHALL be derived solely from stored fan-in/fan-out (I = fanOut / (fanIn + fanOut)) with
no new constant or threshold. A verdict resting on lower-confidence edges (e.g. `name_only`) SHALL
disclose that confidence, and `orphan`/`reachable` conclusions SHALL cross-reference
`find_dead_code` as their sibling rather than duplicating its report.

The config shapes SHALL be `required: [{ from, to, reason? }]`,
`circular: [{ scope, allowed?: string[], reason? }]`,
`reachable: [{ from, to, reason? }]`, `orphan: [{ scope, reason? }]`, and
`moreUnstable: [{ scope, reason? }]`. `required` SHALL require a direct dependency from every
matched source file. For `reachable`, `from` SHALL name the permitted origin prefix and `to` the
protected target prefix. A path pattern MAY contain one whole-segment `$1` capture; target patterns
MUST NOT reference `$1` unless the source pattern binds it. No general regular expression SHALL be
evaluated.

#### Scenario: A required dependency is missing

- **GIVEN** a rule `{ kind: "required", from: "src/handlers/", to: "src/sanitizer" }` and a handler
  file with no path to the sanitizer
- **WHEN** `check_architecture` runs
- **THEN** an `architecture-required-missing` finding names the handler file

#### Scenario: A cycle is flagged unless excepted

- **GIVEN** a `circular` rule over `src/` with an `allowed` exception list, and a dependency cycle
  A → B → A outside the exceptions
- **WHEN** the checker runs
- **THEN** an `architecture-cycle` finding lists the cycle's members in a deterministic order
- **AND** a cycle whose members match an `allowed` entry is not flagged

#### Scenario: A reachability breach and an orphan are distinct findings

- **GIVEN** a `reachable` rule "nothing outside `src/public/` may transitively reach `src/internal/`"
  and an `orphan` rule over `src/lib/`
- **WHEN** an outside file transitively reaches `src/internal/` and a `src/lib/` module has no
  incoming edges
- **THEN** the breach yields `architecture-unreachable-breach` with the offending path, and the
  orphan yields `architecture-orphan` cross-referencing `find_dead_code` for the deletion question

#### Scenario: A capture group expresses the same-folder invariant once

- **GIVEN** a rule with `from: "domains/$1/"` allowing only `["domains/$1/", "shared/"]`
- **WHEN** `domains/billing/a.ts` imports `domains/orders/b.ts`
- **THEN** a violation is emitted, while an import within `domains/billing/` or from `shared/` is not

#### Scenario: An instability inversion is flagged without a threshold

- **GIVEN** a `moreUnstable` rule over `src/core/` and a module whose instability (from stored
  fan-in/fan-out) is strictly lower than a module it depends on
- **WHEN** the checker runs
- **THEN** an `architecture-instability-inversion` finding reports both instability values
- **AND** no configurable threshold participates in the verdict

#### Scenario: Findings are policy-governed, advisory by default

- **GIVEN** any architecture violation and no operator `enforcement.policy` naming its code
- **WHEN** `openlore enforce` runs
- **THEN** the finding is reported but does not block
- **AND** a policy mapping the code to `blocking` makes the same finding gate

### Requirement: DiscloseSpecIndexStalenessThroughAnAtomicReceipt

This domain SHALL conform to the canonical statement of decision `58cd7afe`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `58cd7afe` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

> Decision pointer: 58cd7afe — "Disclose spec index staleness through an atomic receipt" is recorded in `openspec/specs/analyzer/spec.md`; it also affects this domain.

### Requirement: ExposeScoreSemanticsOnSearchResults

This domain SHALL conform to the canonical statement of decision `9eb51001`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `9eb51001` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

> Decision pointer: 9eb51001 — "Expose score semantics on search results" is recorded in `openspec/specs/analyzer/spec.md`; it also affects this domain.

### Requirement: SearchScoresAreSelfDescribing

Every search result served through `search_code` and `search_specs` SHALL carry a `scoreKind`
field naming the score's semantics and polarity (`rrf` and `bm25`: higher is more relevant;
`cosine_distance`: lower is more similar). A numeric relevance score SHALL NOT be served whose
meaning depends on the retrieval mode without that per-result disclosure — disclosure in a source
comment or a top-level `retrievalMode` field alone is not sufficient, because the polarity flip is
per-result-consumable information. Score normalization to a single higher-is-better scale is
permitted but optional; the self-describing field is the requirement.

#### Scenario: Spec search polarity is disclosed

- **GIVEN** a `search_specs` call under semantic mode (cosine distance) and the same call under
  BM25 keyword mode
- **WHEN** results are served
- **THEN** each result's `scoreKind` states which semantics its score carries, so a consumer never
  ranks distance ascending as if it were relevance descending

#### Scenario: No bare mode-dependent score

- **GIVEN** any code path that serves a search score (RRF merge, BM25, or a dense-distance branch)
- **WHEN** the result reaches a tool consumer
- **THEN** the score is accompanied by its `scoreKind`, including on branches that are latent today

### Requirement: PersistStaleregionCompositionInTheEdgeStore

This domain SHALL conform to the canonical statement of decision `fda1fc53`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `fda1fc53` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

> Decision pointer: fda1fc53 — "Persist stale-region composition in the edge store" is recorded in `openspec/specs/analyzer/spec.md`; it also affects this domain.

### Requirement: RetrievalModeGainsAValueWithoutChangingConditionedBehavior

Every retrieval surface — code search, spec search, and orientation — SHALL disclose the
retrieval mode that produced its results, and the closed mode vocabulary SHALL gain a
keyword-with-vocabulary value distinguishing plain keyword retrieval from keyword retrieval with
repository-vocabulary expansion.

The new value SHALL be **additive only** and SHALL NOT alter any behavior conditioned on plain
keyword mode. Specifically: the internal score-scale token SHALL remain the keyword value — the
score scale is unbounded lexical scoring, not rank-fused, in both keyword modes — and the
semantic-upgrade guidance SHALL be emitted in both. Every site conditioning on retrieval mode
SHALL test the keyword/scale **family** rather than string equality with the plain-keyword value,
and a test SHALL fail if a new mode value is added without updating those sites.

Only the expansion terms that made a **non-zero scoring contribution** to at least one returned
result SHALL be reported as having produced a match. Terms that were attempted but scored zero
SHALL NOT be presented as responsible; they MAY be reported separately as attempted. When
expansion is disabled or the lexicon is empty or unverified, the disclosed mode SHALL be plain
keyword and no expansion field SHALL be returned.

Expansion SHALL NOT be described as equivalent to or a replacement for semantic retrieval.

#### Scenario: Adding the vocabulary mode changes no conditioned behavior

- **GIVEN** a repository with a populated lexicon and expansion enabled
- **WHEN** code search, spec search, and orientation are called
- **THEN** each discloses the keyword-with-vocabulary mode, each still reports the unbounded
  lexical score scale, and each still emits the semantic-upgrade guidance verbatim

#### Scenario: Only terms that scored are reported as responsible

- **GIVEN** a query whose expansion set includes a term with no document-frequency entry
- **WHEN** results are returned
- **THEN** that term is not reported as having produced a match

#### Scenario: An empty lexicon reads as plain keyword

- **GIVEN** a repository whose lexicon is empty, unverified, or excluded from an imported bundle
- **WHEN** a search runs
- **THEN** the disclosed mode is plain keyword, no expansion field is present, and the
  semantic-upgrade hint is unchanged

### Requirement: DerivedGraphStructuresAreMemoizedPerAnalysis

The adjacency structures that are pure functions of the analysis artifact — forward/backward
adjacency, the node map, and the call-distance-weighted adjacency — SHALL be computed at most once
per analysis version and reused across tool calls, keyed on the artifact generation the context
cache is keyed on. A tool that walks the graph SHALL NOT rebuild adjacency from scratch on every
invocation.

This names adjacency only. Signals that take per-call inputs beyond the graph (landmark
classification, which is parameterized by churn and dead-code sets) are outside it: they are not
pure functions of the artifact, so memoizing them per analysis version would not be sound.

#### Scenario: A primed orient does no full-graph adjacency rebuild

- **GIVEN** a warm server whose context cache is primed for the current analysis
- **WHEN** `orient` (or `blast_radius` / `find_path` / `analyze_impact`) runs
- **THEN** it reuses the memoized adjacency and performs no full-graph adjacency rebuild,
  producing the same result as recomputing it

### Requirement: ServingCachesInvalidateOnExternalAnalyze

Server-held caches of on-disk artifacts — the graph mapping, the keyword corpus, and the
dependency graph — SHALL invalidate when an external process rewrites the artifact they hold, via
an identity-stamp or attestation check. A long-lived server SHALL NOT serve stale spec links or a
stale search corpus for its process lifetime.

The stamp SHALL describe the bytes actually served: it is taken from the same descriptor the read
came from, so a rewrite landing mid-read causes a miss rather than caching old content under the
new file's identity. Repository configuration is deliberately NOT in this list — it is re-read
rather than cached, so it has nothing to invalidate.

#### Scenario: An external analyze is not invisible to the server

- **GIVEN** a long-lived MCP server and an external `openlore analyze` or `openlore generate` that
  rewrites the mapping and index
- **WHEN** the next tool call reads the affected cache
- **THEN** the cache is refreshed and the tool reflects the new analysis, not the stale one

### Requirement: ConclusionsDiscloseDynamicBoundariesThroughTheConfidenceBoundaryContract

Dynamic-boundary sites SHALL be disclosed through the **existing confidence-boundary contract**,
not through a new response field: the known-unknowable crossing vocabulary SHALL gain a
`dynamic-boundary` kind carrying the structured sites (file, line, `kind`) in scope, so every
conclusion that already assembles a confidence boundary discloses them without a shape addition.
A conclusion surface that today discloses only free-text caveats SHALL render its disclosure
**from** that structured crossing rather than maintaining a parallel one, and each such surface
SHALL be listed here as a shape addition rather than described as unchanged. Those additions are:
`analyze_error_propagation` and `change_impact_certificate` gain a `dynamicBoundaries` field
carrying the crossing (neither assembles a `confidenceBoundary`); the certificate additionally
gains `newPathClaimQualified`, marking that its negative claim is withheld rather than softened;
and `report_coverage_gaps` gains `deadLabelWithheld` on a gap plus a `boundaryWithheld` bucket in
its composition, because an undecided symbol must be counted as neither live nor dead.

Disclosure SHALL be scoped to the subgraph the conclusion traversed, never to the repository. It
SHALL be bounded and deduplicated by kind and file, and a bounded disclosure SHALL carry a
truncation receipt naming the omitted count. A conclusion with no sites in scope SHALL disclose
nothing new.

#### Scenario: A blast radius names the boundary that bounds it

- **GIVEN** a changed symbol whose caller closure includes a file containing a
  `container-resolution` site
- **WHEN** the blast radius is computed
- **THEN** the boundary crossing names that file, line, and kind, and the result is still
  returned

#### Scenario: A clean region stays clean

- **GIVEN** a traversal over a subgraph with no sites, in a repository that has sites elsewhere
- **WHEN** the conclusion is assembled
- **THEN** no dynamic-boundary crossing is attached

#### Scenario: A large boundary set is bounded with a receipt

- **GIVEN** a traversal crossing more sites than the disclosure bound allows
- **WHEN** the conclusion is assembled
- **THEN** the disclosed subset is accompanied by the count of omitted sites

### Requirement: NegativeVerdictsAreQualifiedNearADynamicBoundaryWithoutDoubleDowngrading

A verdict asserting the **absence** of a caller or of risk SHALL be qualified when a dynamic-
boundary site lies in the subject's computable neighborhood.

**Scope is computable, not repository-wide.** A dead-code candidate SHALL be qualified when a
site of kind `reflective-invoke`, `computed-member`, or `container-resolution` occurs in the
candidate's own file, or in a file whose transitive import closure CONTAINS the candidate's module
— the set of files that can name it, which is the forward closure from the SITE, not from the
candidate — restricted to sites whose language matches the candidate's.
The qualification SHALL name the file and line of the specific site that caused it. Sites outside
that closure SHALL NOT qualify the candidate; the existing whole-repository caveat continues to
carry that case.

**No double downgrade.** Where an existing whole-language or synthesized-dispatch downgrade
already applies, the site-based treatment SHALL NOT lower confidence further; it SHALL instead
state the specific site as an **additional named reason**, so the reader learns *which* construct
bounds the answer rather than only *that* the candidate is low-confidence. (The shipped
dynamic-language cap contributes no per-candidate reason of its own, so there is nothing to
replace — the site is what makes that cap legible.) The shipped language-level cap remains the
floor for languages with no matcher. A verdict already
`unverifiable` for another crossing SHALL carry both crossings, never one silently overwriting
the other.

The `also-dead` label in the coverage-gap report SHALL be withheld for a qualified symbol in
favor of the plain gap label. A `dead` or `safe-to-change` claim verified against a qualified
neighborhood SHALL resolve to `unverifiable`, with the boundary named in the verdict's reason and
carried as a structured crossing on the confidence boundary. It SHALL NOT be named in a receipt: a
receipt is minted only for a decided verdict, and that shipped invariant is not weakened to
accommodate this one.

A boundary SHALL NEVER be used to assert the opposite conclusion: the system SHALL NOT report a
symbol as live, tested, or unsafe merely because a boundary is nearby.

#### Scenario: A boundary in an unrelated module does not qualify

- **GIVEN** a dead-code candidate in a module that no file containing a site can import
- **WHEN** candidates are computed
- **THEN** the candidate's confidence is unchanged and no site is cited as its reason

#### Scenario: The specific reason is named alongside the generic cap

- **GIVEN** a Python dead-code candidate already capped at low confidence by the shipped
  dynamic-language rule, whose file contains a `reflective-invoke` site
- **WHEN** candidates are computed
- **THEN** the confidence is unchanged — not lowered a second time — and the stated reason names
  that site's file and line

#### Scenario: Two crossings both survive

- **GIVEN** a `safe-to-change` claim whose subject has both a synthesized-dispatch crossing and a
  dynamic-boundary site
- **WHEN** the claim is verified
- **THEN** the verdict is `unverifiable` and the confidence boundary carries both crossings

#### Scenario: The qualification is one-directional

- **GIVEN** a symbol with a site in its file and no reaching test
- **WHEN** the coverage-gap report is assembled
- **THEN** the symbol is still reported as a gap; the boundary only withholds the `also-dead`
  label and never implies the symbol is tested or reached

### Requirement: DynamicBoundaryFindingIsRegisteredAndAdvisory

A dynamic-boundary crossing inside a conclusion's scope SHALL be emitted as a registered
governance finding with the stable code `dynamic-boundary-in-conclusion-scope` and
`defaultClass: 'advisory'` — the registry's invariant, since blocking is always opt-in. The
finding's `severity` SHALL be carried on the emitted governance finding, never on the registry
entry, and SHALL play no part in classing it.

Emission SHALL occur only where a conclusion qualifies or caps a verdict because of a site, never
for a purely informational disclosure.

#### Scenario: The finding is advisory unless a policy names it

- **GIVEN** a repository with no enforcement policy and a conclusion that capped a verdict at a
  boundary
- **WHEN** the commit gate runs
- **THEN** the finding is reported and the gate does not block; **and WHEN** the policy classes
  the code `blocking`, the gate blocks

### Requirement: AlwaysSelectTiersWithReasonReceipts

`select_tests`, when selecting from a diff, SHALL union three deterministic, git-derived selection
tiers: (1) tests whose own file changed since the base ref, (2) test files new since the base ref —
including untracked, non-ignored test files that a diff never lists — and (3) tests transitively
reaching a changed symbol (the existing mechanism). A deleted test file SHALL NOT be selected. A test
file the analysis has not yet indexed SHALL be selected whole. A diff that touches only test files
SHALL still select them rather than report that nothing changed. Every selected test SHALL carry a `reason`
receipt naming its strongest tier ("included: new test", then "included: test file itself changed",
then "included: reaches changed symbol at depth N") beside the existing `confidence` field, and SHALL
list any other reason that also selected it. The tiers
SHALL only add selections — a tier SHALL never remove a test the reachability walk selected — and
SHALL be computed locally from git — the diff already derived for seeding plus a listing of
untracked files — with no network dependency.

#### Scenario: A changed test file is selected even when unreachable

- **GIVEN** a diff that modifies a test file that reaches no changed production symbol
- **WHEN** `select_tests` runs against that base ref
- **THEN** the test is selected with reason "included: test file itself changed"

#### Scenario: A new test has standing

- **GIVEN** a test file added since the base ref
- **WHEN** `select_tests` runs
- **THEN** the test is selected with reason "included: new test"

#### Scenario: Reachability selections carry their receipt

- **GIVEN** a test selected by the existing backward walk at depth N
- **WHEN** the result is served
- **THEN** it carries "included: reaches changed symbol at depth N" beside its confidence

### Requirement: FlakinessAndStructuralConfidenceDisclosure

A selection whose reaching path traverses synthesized edges SHALL carry a per-test
structural-confidence qualifier naming how many such edges the path crosses and the rules that
produced them, derived from the existing edge-provenance labels (a direct edge for the same pair
takes precedence) — no new scoring constants and no blended score. A directly-resolved selection, and
one selected by an always-select tier, SHALL carry none. The response-level confidence boundary SHALL
be unchanged.

`select_tests` SHALL disclose flakiness as not assessed, and SHALL label no test flaky, while it reads
no test-outcome history. A history reader that labels a test flaky only when runs at identical
tree-hash inputs produced differing outcomes — advisory only, never a selection change — is deferred:
no local history source in the repository records per-test outcomes against a tree hash.

#### Scenario: No history source, no guess

- **GIVEN** a repository with no test-outcome history
- **WHEN** `select_tests` runs
- **THEN** the output discloses that flakiness was not assessed and labels no test flaky

#### Scenario: A heuristic-path selection says so

- **GIVEN** a test whose only reaching path crosses a synthesized dynamic-dispatch edge
- **WHEN** the result is served
- **THEN** that test carries a structural-confidence qualifier naming the heuristic basis, while a
  directly-resolved selection carries none

### Requirement: ValidationErrorsAreActionable

Tool-argument validation failures SHALL be returned as Tool Execution Errors (`isError: true`
results) whose text names the offending parameter, states the expected shape, and includes a
corrected example call — not as JSON-RPC protocol errors — so the calling model can self-correct
(SEP-1303). A rejected call SHALL remain free of side effects. Genuinely malformed protocol frames
(unknown method, unparseable request) SHALL remain protocol errors.

#### Scenario: A wrong argument type yields a self-correctable tool error

- **GIVEN** a call to a tool with a parameter of the wrong type or a missing required parameter
- **WHEN** argument validation fails
- **THEN** the response is a tool result with `isError: true`
- **AND** its text names the parameter, the expected shape, and a corrected example call

#### Scenario: A malformed frame stays a protocol error

- **GIVEN** a request that is not a valid tool call at the protocol level
- **WHEN** the server processes it
- **THEN** a JSON-RPC error is returned, as today

### Requirement: ExactFitTokenBudgeting

When a caller passes `tokenBudget` to `orient`, the handler SHALL fit the whole response, as it is
sent (pretty-printed JSON, including the index-staleness note and the receipt), to that budget. It
SHALL first build the answer for the top `limit` functions exactly as without a budget, with every
file-scoped section computed for that answer's files. When that answer fits, the handler SHALL add
functions ranked past `limit`, each with its call path, from a bounded pool, while the response still
fits, so a budget at least the size of the default answer with its receipt never returns less than it;
exact duplicates among added functions collapse, and a duplicate of an answer function is not added. When the answer
does not fit, the handler SHALL drop whole entries from the lowest-ranked end of its list sections, in a
fixed peripheral-first order, choosing the fewest removals that fit and keeping at least one function;
a call path SHALL be kept exactly when its function is. Governance context (pending, stale, reversed,
and governing decisions, and unreconciled memories), architecture violations, matching specs, and the
file scope SHALL never be dropped. The response SHALL carry a `budget` receipt with the budget, the
estimated tokens of the response as sent, whether it fits, the functions added past `limit`, and the
entries omitted per section. A budget that is not a finite number of at least 1 SHALL be rejected; a `null` budget means no budget.
Fitting SHALL be deterministic. When no budget is passed, output SHALL be unchanged.

#### Scenario: A budget that covers the default answer only adds

- **GIVEN** an orient call whose `tokenBudget` is larger than the default answer
- **WHEN** the handler renders the result
- **THEN** every section other than the functions, call paths, and file list equals the default answer
- **AND** functions ranked past `limit` are added while the response fits, and the receipt counts them

#### Scenario: A small budget trims peripheral sections first

- **GIVEN** an orient call whose `tokenBudget` is smaller than the default answer
- **WHEN** the handler renders the result
- **THEN** whole lowest-ranked entries are dropped, peripheral sections first, with the fewest removals
  that fit
- **AND** each kept function keeps its call path, and the receipt names the omitted count per section

#### Scenario: Governance context survives any budget

- **GIVEN** a pending decision that applies to a file in the answer
- **WHEN** orient runs with a budget too small to fit
- **THEN** the pending decision is still returned, and the receipt reports that the budget was not met

#### Scenario: No budget means no change

- **GIVEN** an orient call without `tokenBudget`
- **WHEN** the handler renders the result
- **THEN** the payload is identical to the pre-change default behavior

### Requirement: InFlightConflictsCarryATextualMergeVerdict

`map_in_flight_conflicts` SHALL annotate each conflict pair between two in-flight changes with a
textual merge verdict from a read-only `git merge-tree` simulation between the two tip commits over
their merge base: `textual-conflict` (git will not auto-merge; the conflicted files are named),
`clean-automerge` (git merges the text; the hazard is behavioral only), or `not-assessed` with a
detail. The simulation SHALL NOT modify the work tree, index, HEAD, refs, or object store of the
analyzed repository, and SHALL NOT run a merge driver or lazy-fetch command that the analyzed
repository chooses. A changed path with a non-default `merge` attribute, `merge.default`,
`merge.renormalize`, branch merge options, replace refs or grafts, or a submodule conflict SHALL
make the pair `not-assessed`. A pair SHALL be `not-assessed`, never `clean-automerge`, when the merge base is
missing or ambiguous, a tip commit is not present locally, one side is an agent task, the pair spans
repositories, or the per-call simulation cap or time budget is reached. The symbol-level hazard classes are
unchanged. The landing suggestion for a `textual-conflict` pair SHALL say so and SHALL NOT call the
pair safe to land in either order.

#### Scenario: A clean auto-merge is distinguished from a real conflict

- **GIVEN** two in-flight branches that both modify the same function but in disjoint parts
- **WHEN** `map_in_flight_conflicts` assesses them
- **THEN** the hazard is retained and annotated `clean-automerge`
- **AND** two branches editing the same lines are annotated `textual-conflict` with the file named

#### Scenario: An unassessable merge is never reported clean

- **GIVEN** a pair whose merge base is missing (a shallow clone) or whose PR head commit is not local
- **WHEN** the map is built
- **THEN** the pair's verdict is `not-assessed` with a detail naming the cause

#### Scenario: The simulation cannot run repository-chosen code or write objects

- **GIVEN** a repository whose attributes select a merge driver command
- **WHEN** the merge is simulated
- **THEN** the driver command does not run
- **AND** the repository's object store is unchanged

### Requirement: PublicSurfaceRuleCodesAndSuggestedBump

Every breaking or potentially-breaking change, and every added export, produced by
`certify_public_surface` in diff mode SHALL carry stable rule codes from a closed, documented set
(`export-removed`, `export-renamed`, `export-visibility-reduced`, `export-added`, `param-removed`,
`param-required-added`, `param-became-required`, `param-type-narrowed`, `param-kind-narrowed`,
`type-param-narrowed`, `return-type-narrowed`, `return-type-widened`, `async-changed`,
`signature-unprovable`), in addition to its human-readable reasons; a non-breaking change with no
contract effect carries none. The twelve breaking-classed codes and
`return-type-narrowed`, `return-type-widened`, `async-changed`, `signature-unprovable`), in addition
to its human-readable reasons; a non-breaking change with no contract effect carries none. The eleven
breaking-classed codes and
`signature-unprovable` SHALL be registered in `FINDING_CODE_REGISTRY` with source `public-surface`
and default class `advisory`, and the diff verdict SHALL include one governance finding per such
code per changed export — severity `error` for a breaking-classed code and `warning` for
`signature-unprovable` — so the caller that runs the tool can gate an individual rule with an
`enforcement.policy`. The `potentially-breaking` class SHALL keep its meaning:
`signature-unprovable` SHALL NOT be a breaking-classed code. The verdict SHALL include a
`suggestedBump`: `major` when any change is `breaking`; otherwise withheld (`null`, with a reason)
when any change is `potentially-breaking` or any changed code file is in a language whose
signatures are not classified; otherwise `minor` when an export was added, else `patch`. The
consumer disclosure SHALL state that only in-repo consumers were checked and SHALL NOT claim that
sibling repositories are checked.

#### Scenario: A removed export carries its rule code and a finding

- **GIVEN** a diff that removes an exported symbol
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change carries rule code `export-removed` alongside its reason
- **AND** the verdict's findings include an `export-removed` finding of severity `error`

#### Scenario: Per-rule gating

- **GIVEN** an `enforcement.policy` mapping `export-removed` to `blocking` and nothing else
- **WHEN** a diff both removes an export and narrows a parameter type
- **THEN** only the `export-removed` finding resolves to blocking; `param-type-narrowed` stays
  advisory

#### Scenario: Suggested bump is never unproven-safe

- **GIVEN** a diff whose only surface change is a newly added export
- **WHEN** the verdict is assembled
- **THEN** `suggestedBump` is `minor`, and a diff with any breaking change yields `major`
- **AND** a diff with a `potentially-breaking` change and no breaking change withholds the bump
  and emits a `signature-unprovable` finding of severity `warning`

#### Scenario: Changed code the classifier does not read withholds the bump

- **GIVEN** a diff that changes a Go, Vue, or shell file (tracked, untracked, or renamed away)
- **WHEN** the verdict is assembled
- **THEN** `suggestedBump` is withheld with a reason, even if the TypeScript part alone would be
  `minor` or `patch`; a changed test, Terraform, or config file does not withhold it

#### Scenario: A widened return type carries its own rule code

- **GIVEN** a diff that widens an exported function's return type
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change carries rule code `return-type-widened`, registered in
  `FINDING_CODE_REGISTRY` as a breaking-classed `public-surface` code

#### Scenario: An ambient declaration has no implementer

- **GIVEN** a diff that narrows the return type of `declare function f(): string | number;`
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change is `non-breaking` and carries no rule code, because an ambient declaration
  describes code that already exists and has no implementer to break

#### Scenario: An optional parameter admits undefined

- **GIVEN** a diff that rewrites `f(x: number | undefined)` as `f(x?: number)`
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change is `non-breaking`: an optional parameter's type IS `T | undefined`, so
  every existing call site still compiles

#### Scenario: A narrowing that cannot be called safe

- **GIVEN** a diff that narrows a return type away from `any`, or narrows the element type of a
  mutable array, or narrows a `Generator`'s third type argument
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** each is `potentially-breaking` with rule code `signature-unprovable`, never
  `non-breaking`: a caller may already assign an `any` result anywhere, a holder may write into an
  array, and `Generator`'s `TNext` is a parameter of `next`
- **AND** the same holds inside a covariant generic: `Promise<any>` to `Promise<number>` is
  `potentially-breaking`, because the comparison descends there and the check must too
- **AND** an `any` that did NOT change does not make an unrelated narrowing unprovable:
  `Record<string, any> | undefined` to `Record<string, any>` stays a plain narrowing

#### Scenario: A rest parameter is its own contract

- **GIVEN** a diff that turns `f(...rest: number[])` into `f(rest?: number[])`, or the reverse
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** it is `potentially-breaking` with rule code `signature-unprovable` and a reason
  naming the rest parameter, never a change reported to have no observable effect

#### Scenario: A changed member the compared set does not hold

- **GIVEN** a diff that changes a class, interface or abstract member METHOD declaration
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the verdict is not `non-breaking`: the count of changed member method declarations is
  stated, the suggested bump is withheld, and the answer says their compatibility was not assessed,
  and the soundness note says a property, field or enum member is not a declaration the graph holds
  at all, so a change to one is neither counted nor assessed

#### Scenario: The counts line beside a withheld verdict

- **GIVEN** a verdict driven by something not assessed rather than by a counted change
- **WHEN** the certificate is printed
- **THEN** the not-assessed count is stated beside the breaking, potentially-breaking and
  non-breaking counts, so a non-zero verdict never appears over three zeros

#### Scenario: The surface listing and what it did not read

- **GIVEN** a repository holding code in a language whose exports are not read, for example Go,
  C++ or Lua
- **WHEN** the public surface is listed
- **THEN** the answer is not complete, and names how many files hold exports it did not read
- **AND** a name written more than once in one file, such as an overload head above its
  implementation, is listed once

#### Scenario: A member change nobody can act on

- **GIVEN** a diff that adds a private member, changes a member of a class the file does not
  export, or only reformats a member declaration
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** nothing is counted as not assessed, and the bump is suggested as usual: the member
  count covers members of exported owners, read past their formatting

#### Scenario: An owner this reader cannot prove private

- **GIVEN** a class exported only through a barrel (`export { Client } from './c.js'`), whose
  method loses a required parameter
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the change is counted and the verdict is not an all-clear: a name absent from a file's
  own export set is not thereby private
- **AND** reading past formatting never erases a difference inside a string literal, and a member
  named `private` is not read as a private member

#### Scenario: Every reason the bump is withheld

- **GIVEN** a diff where more than one gap fires at once
- **WHEN** the bump is withheld
- **THEN** the reason names every firing cause, and the not-assessed count is named by unit —
  files, symbols and member declarations counted apart

#### Scenario: A listing that shows its own boundary

- **GIVEN** a public surface listing that is not complete
- **WHEN** it is printed by the CLI, not only as JSON
- **THEN** each reason it is incomplete is printed with it

#### Scenario: A definition that moves behind a re-export

- **GIVEN** an exported symbol whose definition moves to another file, while the original module
  path keeps exporting the name (`export { x }`, `export { x } from './b.js'`, or
  `export { nx as x } from './b.js'`, which keeps the public name behind an alias)
- **WHEN** `certify_public_surface` classifies the diff
- **THEN** the move is not reported as a rename or as a removal, because no consumer's import
  changed, and the symbol's contract is classified against the definition the re-export now names
  — a move that also changes the signature is classified by that change, and is never silenced
- **AND** the moved definition is not also reported as a new export at its new path
- **AND** the re-export is credited only for the MODULE it names: the specifier is resolved to a
  file in the analyzed set and that file, or a module it re-exports from, must serve the name —
  so a re-export of a module that does not exist, or that does not hold the name, is the removal
  it is, even where an unrelated file declares the same name
- **AND** EVERY `export *` clause in a file is read, not only the last one, and each is followed
  where its target is in the analyzed set; a chain of barrels is followed to the module that
  serves the name
- **AND** a specifier this reader did not resolve to a file it read is a file NOT READ, so the
  verdict is withheld; it is a provable removal only where the specifier is relative and names no
  module ON DISK (a file git does not list, such as generated code, is still a module) WHERE THIS
  READER COULD LOOK — a path that leaves the analyzed directory, such as a sibling package in a
  monorepo, is a path it did not probe and so is not proof — or where the file it names was read
  and does not serve the name — and this holds for `export *` as it does
  for a named clause
- **AND** where a cap of this reader's own stopped the pre-reading, the answer says so, rather than
  reporting its own limit as a fact about the code
- **AND** the reader may read a module OUTSIDE the compared set so a re-export's target can be
  looked at — a definition de-duplicated into an untouched module is a move, not a removal — and
  such a module is never itself reported as a change
- **AND** where the chain leaves the analyzed set — a package this reader does not read — or
  cycles, the verdict is withheld rather than called breaking or called safe, and the reason names
  which of those it found AT THE HOP THAT STOPPED THE ANSWER, not at the first hop
- **AND** a re-export read from text inside a string literal is not a re-export
- **AND** a name the head file declares itself at TOP LEVEL governs it: a function replaced by a
  constant of the same name is still a change to the surface, while a nested binding of that name
  inside some other function is not a declaration of the module's export
- **AND** a declaration is TOP LEVEL by brace depth, not by column: a binding at column zero
  inside a block is not the module's declaration of that name
- **AND** for a symbol with no signature to classify — a class, const, type or interface — the
  DECLARATION TEXT is compared: the same declaration proves the move changed nothing, and a
  different one is disclosed as not assessed rather than called non-breaking
- **AND** the comparison is of ONE line, so a declaration whose contract is not CLOSED on that line
  — a body on the lines below, or a statement that does not end there — is disclosed as not
  assessed, never as "the same declaration"; the line must DECLARE the name — an `export { X };`
  list is not a declaration — and where MORE THAN ONE line declares it, as merged `interface`
  blocks do, one line is not the declaration either; a comment and a regex literal on the line are
  read as such, a line without a terminating semicolon proves the statement ended only where the
  line ends where an expression can end AND the next line of CODE — comments and a literal's body
  are not code — cannot continue it, and an un-annotated
  variable is compared by its initializer, the only contract it has
- **AND** a name declared MORE THAN ONCE at top level on either side — an overload set, or merged
  declaration blocks — is not classified by the one signature the graph holds for it: where those
  declarations are not the same text on both sides the change is not assessed, whether the
  definition moved or changed in place, and where they are the same nothing is said. A declaration
  inside a function body is not one of them, and declarations are counted PER MEANING — a value, a
  type and a namespace under one name are one declaration each, so the companion-type and
  static-property idioms are classified rather than withheld. The compared signature speaks for the
  VALUE declaration only: a change to any other EXPORTED meaning under the same name is not assessed
  and is named as a sibling, never reported as nothing and never called an overload set; a
  module-private declaration is not on the surface, so changing one says nothing, and a declaration
  the file exports in a list (`export { run };`, `export default run`) is public however its own
  line reads, and the `export` keyword may sit on the line ABOVE the declaration's own keyword,
  however far above — while `o.export` is a property of the expression above, not this
  declaration's keyword, while a `.` closing a run of digits that BEGINS with a digit (`3.`, `1_0.`)
  is read as the end of a number rather than as naming a property — a receiver that merely ends in
  a digit or an underscore run (`obj2.`, `0.1.`, `_1.`) is a property access, and a run reached
  through a letter (`0x1.`, `1e3.`) is read as a property access too, which withholds a verdict it
  could have given but states nothing false
- **AND** the unit compared is the DECLARATION, not its first line: it begins where its STATEMENT
  begins, and runs to the `;` outside every bracket, or to a line break after which no line of code
  can continue the statement — so a wrapped overload head and a member dropped from a multi-line
  interface are both read. A `}` at depth zero closes a type literal in a generic constraint as
  often as a body, so the brace alone does not end the declaration: what follows it carries it on
  where that could not begin a statement of its own (`>(x: T): void;`, `| null`, `as const`,
  `.bind(null)`), and ends it where it could (`register(N);`, an IIFE, a `[1, 2].forEach(…)`), so
  the statement below a body that needs no semicolon is not read as part of it. In Python the unit
  is the `def` or `class` head — `async` included — which ends at the `:` outside every bracket, and
  column zero IS top level because indentation is the nesting; its mask erases `#` comments and
  single- and triple-quoted strings, so a `def` written in a docstring is not a declaration,
  `a / b / c` is not read as a regex literal, and a `#` inside a default string does not cut the
  declaration short — the mask KEEPS the `#` that opens a comment and erases its body, which is how
  the reader tells the two apart, so a comment inside a declaration's head is not compared while a
  parameter beside it is. Where a declaration runs past the span this pass reads, or
  the span stopped before the name, matching text proves nothing and the change is not assessed
- **AND** no answer states a before or after signature it did not READ WHOLE: where the pair was
  not compared — a declaration read only as far as its first line, a module the reader did not
  read, an overload set no single signature speaks for — neither side is stated, in place or after
  a move, because two truncated prefixes are equal and read as proof the declaration did not
  change. There is then no contract to pin, so the finding's discriminator names the rule code that
  withheld the verdict; no acceptance can be recorded for it either way, since an unprovable
  signature change is advisory and not an acceptable break. A REMOVAL is acceptable, and where its
  declaration was not read whole it now carries no discriminator rather than a truncated first
  line, so an entry accepted against that prefix re-fires once for review. A pair that WAS read
  whole is still stated: the
  graph holds one signature per name, so for an overload set the pair can be identical beside a
  sentence saying the declarations differ
- **AND** a literal that follows a RESERVED keyword — `return /{/`, `case /x/` — is read as the
  literal it is, so its braces are not counted as the file's own, while a property or identifier
  spelled like one (`o.of / 2`) is division: read as a keyword, the regex it opened ate the rest of
  the line and the `export` after it was certified removed
- **AND** every withheld verdict here is gated on the name's declarations having CHANGED: an
  untouched symbol in a file this reader could not read, or whose definitions it cannot tell apart,
  says nothing at all rather than flipping the verdict and withholding the bump; and an answer that
  says it cannot tell which definition the export names states no before or after signature, which
  would be the signature of whichever definition it guessed
- **AND** where this reader cannot read a file's declarations — it is past the size this pass scans,
  or its braces do not balance because a literal went unrecognized, so no declaration's nesting is
  proven — the overload check is NOT read as "nothing is declared more than once": the change is not
  assessed and the gap is disclosed. A silent skip of this reader's own check certified a removed
  public overload as `non-breaking` with a `patch` bump
- **AND** where more than one definition in a file carries the compared name, the one at TOP LEVEL
  is the export; where that does not single one out, which definition the export names is not
  assessed, so a change to a function-scoped definition is never reported as a change to the
  surface and a change to the exported one is never read as no change at all
- **AND** the answer states that a type is compared as the TEXT of its annotation, so two
  identical annotations resolving to different types read as unchanged: type identity is not
  assessed
- **AND** where the name's new home cannot be read, the reason names which cause was found: a
  specifier outside the analyzed set, a package, an `export *`, or more than one candidate
- **AND** a genuinely new export of a name that moved at another path is still reported
- **AND** a symbol that is genuinely gone from the surface is still breaking

### Requirement: AcceptedBreakageBaselineRequiresJustification

The system SHALL support recording intentionally accepted breaking changes in a checked-in,
human-readable baseline at `.openlore/public-surface-baseline.jsonl`: a fixed header line, then one
sorted JSON record per accepted breakage naming the rule code, the subject (`file::symbol`), the
finding's discriminator (which break: the canonical before and after contract — parameter names,
types, and return type, without formatting or comments — or the removed contract or declaration,
or the rename target), a
justification, and an optional decision id. An entry SHALL match only a finding with the same
code, subject, and discriminator, so accepting one break never hides a later, different break of
the same rule on the same symbol. Only breaking-classed public-surface rule codes SHALL
be acceptable. An acceptance entry SHALL require a justification — the accept operation
(`openlore certify-public-surface --base <ref> --accept --justification <why>`) refuses without
one, before any analysis runs, and writes nothing. An acceptance MAY anchor to a recorded decision
id, which SHALL be current when the acceptance is written; the acceptance then participates in the
decision store's supersede lifecycle: an acceptance whose decision is superseded, rejected, or not
recorded SHALL be flagged stale (citing the live superseder when there is one) rather than honored
silently, and re-accepting such an entry without a new current decision SHALL be refused rather
than silently removing its anchor. Diff mode SHALL report only findings beyond the baseline in `findings[]`, listing
baseline-matched findings as `accepted` (with their justification) rather than omitting them;
the verdict, per-class summary, and suggested bump SHALL still count an accepted breaking change.
A baseline that cannot be read or parsed SHALL honor no acceptance and SHALL say why, and the accept
operation SHALL NOT overwrite it, nor accept findings computed against a fallback base. The baseline
operation SHALL NOT edit `.gitignore`: it SHALL report whether Git tracks, would track, or ignores
the baseline, and for an ignored baseline give the one command that adds it, so no ignore rule
change can expose another `.openlore/` file such as `config.json`.
This baseline is the surface-specific complement of the generic frozen-class ratchet
(`EnforcementBaselineRatchet`); the two share the `code` + `subject` identity vocabulary and
compose rather than compete.

- **Implementation**: `applyAcceptedBaseline::src/core/services/mcp-handlers/public-surface-baseline.ts`

#### Scenario: Acceptance requires a reason

- **GIVEN** a breaking finding the operator wants to accept
- **WHEN** `certify-public-surface --accept` is invoked without a justification
- **THEN** the command refuses and writes nothing

#### Scenario: An accepted break stops blocking but stays visible

- **GIVEN** a baseline entry for `export-removed` on symbol `parseLegacy` with a justification
- **WHEN** the same finding fires on a later run
- **THEN** it is reported as `accepted` (with the justification), contributes no finding to
  `findings[]`, and any NEW breaking finding still reports normally

#### Scenario: A superseded decision anchor expires the acceptance

- **GIVEN** an acceptance anchored to decision `a1b2c3d4`, which is later superseded
- **WHEN** the verdict is assembled
- **THEN** the acceptance is flagged stale (citing the live superseder) instead of silently
  suppressing the finding

#### Scenario: A different break of the same rule still reports

- **GIVEN** an acceptance of `param-type-narrowed` on `foo` for narrowing parameter `a`
- **WHEN** a later change also narrows parameter `b`
- **THEN** the new `param-type-narrowed` finding is reported, and the old entry is listed as
  unmatched

#### Scenario: A corrupt baseline honors nothing

- **GIVEN** a baseline file with an invalid record
- **WHEN** the verdict is assembled
- **THEN** every breaking finding is reported, and the baseline block states why no acceptance
  was honored

### Requirement: ConsumerWeightedBreakingVerdicts

Each breaking change SHALL carry a split class: `breaking-consumed` (at least one indexed consumer
binds the symbol; the consumer list and the consumer count are the evidence) or
`breaking-unconsumed-in-index` (zero indexed consumers). Indexed consumers SHALL be those that bind
the symbol under the name it had at the base: resolved callers; files that import it by that name
(aliases resolved, through re-exporting modules, so a const, class, or type counts); files that
import its module whole (a default, namespace, or module import, labeled as possible use); and —
for a symbol no longer defined under that name — unresolved calls to it from those files or its
own file. Each consumer is labeled with how it binds. A caller already on a renamed symbol's new
name, and a caller in the same file as a symbol whose export was only removed, SHALL NOT count.
The census SHALL say where its import evidence came from and what it cannot see (imports the
analyzer does not resolve, aliased re-exports), and SHALL work from a checkout moved after the
index was built. The change's `breaking` class, the overall
verdict, and the suggested bump SHALL be unchanged by the split. The external/unindexed-consumer
boundary SHALL remain disclosed on both splits — zero indexed consumers is NEVER presented as
"safe". With federation scope requested, consumers in indexed sibling repos SHALL count toward
`breaking-consumed` via the existing cross-repo consumer resolution (matched by symbol name), and
the verdict SHALL name the repos consulted and skipped, attribute capped consumers to their own
symbol, and disclose breaking changes that share a name; without federation scope, or when no
sibling repo was consulted, the disclosure SHALL honestly state that only in-repo consumers were
checked.

- **Implementation**: `assembleSurfaceDiff::src/core/services/mcp-handlers/public-surface.ts`

#### Scenario: A consumed break names its consumers

- **GIVEN** a breaking change to a symbol with three indexed callers
- **WHEN** the diff verdict is assembled
- **THEN** the change is classed `breaking-consumed` and lists the three consumers as evidence

#### Scenario: An index built after the change still sees the consumers

- **GIVEN** a removed export whose caller still calls it, in an index rebuilt after the removal
- **WHEN** the diff verdict is assembled
- **THEN** the change is `breaking-consumed`, citing the caller as an unresolved call

#### Scenario: A consumer that no longer writes the name is not listed

- **GIVEN** an index built at a past commit that names a file as a consumer of the symbol, and that
  file as it is now does not write the name anywhere
- **WHEN** the diff verdict is assembled
- **THEN** the file is not listed as a consumer, because a by-name consumer writes the name — an
  alias writes it in its import clause — while a whole-module consumer, and a file this reader
  could not read, stay listed

#### Scenario: Zero indexed consumers is not "safe"

- **GIVEN** a breaking change to a symbol with no indexed caller
- **WHEN** the diff verdict is assembled
- **THEN** the change is classed `breaking-unconsumed-in-index` and the external-consumer
  known-unknowable boundary is still disclosed

#### Scenario: Federation widens the consumer census honestly

- **GIVEN** a breaking change whose only consumer lives in an indexed sibling repo
- **WHEN** the verdict is assembled with federation scope
- **THEN** the change is `breaking-consumed` citing the cross-repo consumer; without federation
  scope it is `breaking-unconsumed-in-index` with a disclosure that sibling repos were not checked

### Requirement: ScenarioVerificationPathsAreComputedAndBounded

`audit_spec_coverage` SHALL label each scenario of a requirement with a resolvable symbol
anchor as `verification-path-exists` (at least one test reaches an anchored symbol via the
existing backward reachability, with the reaching tests named) or `no-reaching-test`; scenarios
of a requirement without a resolvable anchor SHALL be labeled `not-assessable` with the reason.
The response SHALL state the sound direction verbatim: a verification path existing means a
test reaches the anchored code, never that the test asserts the scenario's behavior. The label
vocabulary SHALL be closed, and the sibling link-status vocabulary (unwanted/predated) SHALL be
cross-referenced, not duplicated.

#### Scenario: A reaching test yields a named verification path

- **GIVEN** a requirement anchored to `chargeCard` and a test whose reachable set includes
  `chargeCard`
- **WHEN** `audit_spec_coverage` runs
- **THEN** each of the requirement's scenarios is labeled `verification-path-exists` naming
  that test, and the reachable-is-not-asserted sentence is present

#### Scenario: A missing anchor is not-assessable, never guessed

- **GIVEN** a requirement whose anchor does not resolve against the graph
- **WHEN** `audit_spec_coverage` runs
- **THEN** its scenarios are labeled `not-assessable` with the anchor reason, and no reaching
  test is claimed

### Requirement: RetrievalHandlersCarryTheCoverageVerdict

Every handler whose answer is produced by retrieval — code search, spec search, and the symbol
selection inside the orientation briefing — SHALL carry the coverage verdict and, when the verdict is
not `covered`, the question-kind disclosure. The verdict SHALL be part of the handler's structured
output, subject to the same dispatch-time shape enforcement as the rest of the conclusion contract.

#### Scenario: Search carries its verdict

- **GIVEN** any code or spec search request
- **WHEN** the handler responds
- **THEN** the structured output carries a coverage verdict

#### Scenario: Orientation states when it found nothing relevant

- **GIVEN** a task description whose terms match no indexed symbol beyond noise
- **WHEN** the orientation briefing is produced
- **THEN** it reports that the task is not covered by the index instead of listing its highest-ranked
  unrelated symbols, and the rest of the briefing (specs, decisions, staleness) is still returned

#### Scenario: The verdict survives the dispatch contract check

- **GIVEN** a retrieval-backed handler whose output omits the verdict
- **WHEN** the conclusion shape is enforced at dispatch
- **THEN** the omission is reported as a contract violation

### Requirement: RetrievalCannotClaimCoverageOverUnreadContent

`orient` and `search_code` are the first tools an agent calls, so a confident empty answer there is
the most expensive possible failure: the agent stops looking. Both SHALL account for material in
scope that the index could not read, and SHALL NOT render "I found nothing" and "I could not read
it" identically.

A verdict of `covered` SHALL be unsayable when material in scope was unparseable, contributed no
usable tree, exceeded a size cap, was abandoned at the parse budget, decoded lossily, lost its
grammar, had analysis breadth shed under memory pressure, or whose readability record is itself
present and unreadable. In each of those cases the verdict SHALL be `partial`, the cause SHALL be
named in the coverage conclusion's `unreadable` field and in the `parseHealth` boundary, and the
verdict the evidence alone would have produced SHALL travel as `evidenceVerdict`. `uncovered` is
equally unsayable there: a repository with one bad file is not uncovered, and a repository where two
of three files never parsed has not established that nothing matched.

The readability signal SHALL be repository-wide, not scoped to the files the result set surfaced: a
file that produced zero symbols never surfaces, and its silence is exactly what a confident empty
answer rests on. It SHALL be read from the persisted parse-health artifact, never recomputed, so the
disclosure adds no measurable cost to the hot path, and an absent artifact SHALL continue to mean a
clean repository.

An index that exists and cannot be vouched for SHALL be refused with the same `notReady` conclusion
the graph-dependent tools already return, rather than served as ranked results. An absent index, or
an index whose graph is unavailable, SHALL continue to be answered as before — and so SHALL an index
whose context matches its published generation but could not be read into a graph context, since its
bytes are attested and its staleness disclosure and background repair are what answer that state.

#### Scenario: A file that produced zero symbols is still disclosed

- **GIVEN** a repository holding a source file the grammar could not parse into any symbol
- **WHEN** `orient` or `search_code` answers a query that surfaces only the readable files
- **THEN** the verdict is `partial` and the boundary names the unparsed file, even though no result
  set could ever surface it

#### Scenario: Nothing matched over unread material is not an abstention

- **GIVEN** a repository with unparseable files and a query that matches no indexed symbol
- **WHEN** `search_code` answers
- **THEN** the verdict is `partial` with `evidenceVerdict: "uncovered"`, not a bare `uncovered`

#### Scenario: An unattested index is refused, not served

- **GIVEN** an analysis whose artifacts no longer hash to their published generation
- **WHEN** `orient` or `search_code` is called
- **THEN** it returns the shared `notReady` refusal with its reason and remedy, and no ranked results

#### Scenario: An attested but unreadable context keeps its staleness answer

- **GIVEN** an analysis whose context matches its generation but holds no usable graph, and a source
  file newer than it
- **WHEN** `orient` answers
- **THEN** it serves the ranked results with `indexStaleness` naming the newer file, and schedules the
  background repair, rather than refusing

#### Scenario: A clean repository is unchanged

- **GIVEN** a repository with no parse-health artifact and an attested index
- **WHEN** `orient` or `search_code` answers
- **THEN** the verdict and the response are exactly as before this requirement, with no boundary and
  no readability field

### Requirement: InsertionPointsWithholdRecommendationWithoutStrongEvidence

`suggest_insertion_points` SHALL NOT recommend a location when the retrieval that produced its
candidates carries an `uncovered` verdict. It SHALL return the abstention with its reason and the
question kind, because a confidently-named wrong insertion point costs more than no answer.

When the verdict is `weak`, the tool SHALL return its candidates — they remain worth inspecting —
but SHALL withhold the action recommendation built on them: the per-candidate insertion strategy and
the next-step instructions SHALL be absent, and the coverage disclosure SHALL be present. Naming a
location is information; telling an agent how to edit it is advice, and advice resting on incidental
evidence is what produced a recommended edit inside an unrelated function.

#### Scenario: No insertion point is invented for an uncovered task

- **GIVEN** a feature description whose retrieval verdict is `uncovered`
- **WHEN** insertion points are requested
- **THEN** no location is recommended, and the response states that the task is not covered

#### Scenario: A weak verdict returns locations without advice

- **GIVEN** a feature description whose every candidate rests on incidental evidence
- **WHEN** insertion points are requested
- **THEN** the candidates are returned with the coverage disclosure, and no candidate carries an
  insertion strategy and no next-step instructions are returned

#### Scenario: A covered task is unaffected

- **GIVEN** a feature description whose retrieval verdict is `covered`
- **WHEN** insertion points are requested
- **THEN** locations are recommended exactly as before this requirement, each with its insertion
  strategy and the next steps

### Requirement: Specification Workflow Tool Registration

The MCP server SHALL register `prepare_spec_generation` and `prepare_spec_repair` as read-only tools with machine-readable input schemas, structured responses, and read-only tool annotations. They SHALL be available in the full surface and in the ordinary default surface used by an unqualified OpenLore MCP server; the navigation-only escape preset MAY omit them.

#### Scenario: Client connects to the default MCP surface

- **WHEN** a client starts OpenLore MCP without selecting a preset
- **THEN** both specification preparation tools are discoverable
- **AND** their annotations do not claim destructive or write behavior

#### Scenario: Client requests the navigation-only surface

- **WHEN** a client explicitly selects the navigation-only preset
- **THEN** OpenLore may omit the specification workflow tools to preserve that preset's narrow purpose

### Requirement: Composite Handlers Reuse Canonical Evidence Services

The composite handlers SHALL reuse the same domain-evidence, mapping, audit, drift, and structural-difference services as their atomic MCP counterparts. They SHALL NOT invoke an LLM or maintain a second client-specific implementation of those observations.

#### Scenario: Atomic and composite observations are compared

- **WHEN** the same analyzed repository and domain are queried through a composite and its corresponding atomic tools
- **THEN** equivalent observations have identical provenance and domain membership
- **AND** no observation differs because it was re-inferred in the composite handler

### Requirement: Composite Argument And Error Contracts

Generation SHALL reject an unknown requested domain with available-domain guidance. Repair SHALL accept an existing specification even when its current analyzed domain is absent, and SHALL distinguish absent specifications, unavailable analysis, stale artifacts, and bounded partial results with stable machine-readable states.

#### Scenario: Generation domain is unknown

- **WHEN** `prepare_spec_generation` receives a domain that is not present in reconciled analysis
- **THEN** it returns a typed unknown-domain response with available domains
- **AND** it does not silently substitute undomained or repository-wide evidence

#### Scenario: Repair specification does not exist

- **WHEN** `prepare_spec_repair` targets a name for which no specification exists
- **THEN** it returns a typed absent-specification response
- **AND** it does not reinterpret the request as Generate

### Requirement: DeadFlaggedGapsRankBelowLiveGaps

`report_coverage_gaps` SHALL rank a gap flagged `alsoFlaggedDead` below every gap that is not so flagged, regardless of its significance signals or fan-in. Within each of the two groups the existing order SHALL apply unchanged: load-bearing label first, then raw fan-in, then a stable file-and-name tiebreak.

Ranking SHALL remain deterministic and derived from existing labels; no composite score and no new tuning constant SHALL be introduced.

#### Scenario: A dead-flagged hub does not outrank a live gap

- **GIVEN** a dead-flagged gap with the `hub` signal and fan-in 26, and a live gap with no significance signal and fan-in 1
- **WHEN** the gaps are ranked
- **THEN** the live gap is returned before the dead-flagged hub

#### Scenario: Order within a group is unchanged

- **GIVEN** two live gaps, one labelled `chokepoint` and one unlabelled with higher fan-in
- **WHEN** the gaps are ranked
- **THEN** the labelled gap precedes the unlabelled one, as it does today

#### Scenario: Truncation does not hide every live gap

- **GIVEN** more dead-flagged gaps than the result limit and at least one live gap
- **WHEN** the result is truncated to `maxResults`
- **THEN** every returned live gap precedes any dead-flagged gap, and the truncation receipt states how many of each were omitted

### Requirement: DeadFlagCarriesItsReason

A gap flagged `alsoFlaggedDead` SHALL carry a stable reason: `no-callers` when its fan-in is zero, and `dead-via-unreachable-callers` when its fan-in is above zero and it is still unreachable from an entry point. The existing `alsoFlaggedDead` boolean SHALL keep its current meaning.

The result SHALL state that `dead-via-unreachable-callers` marks a reachability the analysis could not decide — the signature of a dynamic, reflective, or registry-mediated inbound edge — and SHALL NOT present it as evidence that the code is unused.

#### Scenario: Resolved callers that are themselves unreachable

- **GIVEN** a symbol with 26 resolved callers, all of them unreachable from any entry point
- **WHEN** it is reported as a gap
- **THEN** it carries `alsoFlaggedDead` with reason `dead-via-unreachable-callers`, and the result names the undecided-reachability caveat

#### Scenario: A genuinely uncalled symbol

- **GIVEN** a symbol with no resolved caller
- **WHEN** it is reported as a gap
- **THEN** it carries `alsoFlaggedDead` with reason `no-callers`

### Requirement: GapPageDisclosesItsComposition

The result SHALL report how many of the returned gaps are live and how many are dead-flagged, and the same split for the omitted remainder. A caller SHALL be able to tell a page of untested load-bearing code from a page of undecidable reachability without inspecting every entry.

#### Scenario: A mostly dead-flagged gap set is legible at a glance

- **GIVEN** 264 gaps of which 210 are dead-flagged
- **WHEN** the first page of 20 is returned
- **THEN** the response states the live and dead-flagged counts for both the returned page and the omitted remainder

### Requirement: EveryDraftReachesAReasonedVerdict

Consolidation SHALL assign every draft a terminal disposition — `promoted`, `merged-into` with the surviving decision id, or `rejected` — together with a stable reason code drawn from a source-declared registry. A draft SHALL NOT be removed, skipped, or left pending without a disposition.

The disposition and its reason SHALL be persisted with the draft id, so the verdict outlives the background run that produced it.

#### Scenario: A rejected draft carries its reason

- **GIVEN** a draft whose subject matter no supporting diff evidence covers
- **WHEN** consolidation runs
- **THEN** the draft is recorded `rejected` with reason `no-supporting-diff`, retrievable by its id

#### Scenario: A merged draft names its survivor

- **GIVEN** two drafts describing the same decision
- **WHEN** consolidation merges them
- **THEN** the absorbed draft is recorded `merged-into` with the id of the surviving decision

#### Scenario: No draft disappears

- **GIVEN** any set of drafts
- **WHEN** consolidation completes
- **THEN** every input draft has a persisted disposition, and the count of dispositions equals the count of drafts

### Requirement: RecordDecisionDisclosesDraftStatusAndVerdict

`record_decision` SHALL state in its response that it records a draft subject to diff-grounded consolidation, return the draft id, and name the exact command that reads the verdict. Its tool description SHALL describe the same contract; it SHALL NOT imply that the decision is final on return.

A `record_decision` call whose content and anchors match an already-decided draft SHALL return that draft's disposition and reason instead of silently creating a second draft.

#### Scenario: The caller learns where to read the outcome

- **WHEN** `record_decision` succeeds
- **THEN** the response carries the draft id, the draft status, and the exact command that reports its disposition

#### Scenario: Re-recording a rejected draft returns the verdict

- **GIVEN** a draft already rejected with reason `not-in-consolidated-set`
- **WHEN** the same content and anchors are recorded again
- **THEN** the response reports the existing disposition and reason rather than creating a new pending draft

### Requirement: AuthorStatementSurvivesConsolidationRewrite

When consolidation re-derives a decision's content from diff evidence, the agent-recorded title and rationale SHALL be retained as `authorStatement` on the resulting decision, and the response SHALL disclose that the served content is `llm-extracted` with `verificationEvidence: git-diff`. Recorded author text SHALL never be discarded or rewritten in place.

#### Scenario: The author can see what replaced their wording

- **GIVEN** a draft promoted with re-derived content
- **WHEN** the decision is read
- **THEN** the served content is disclosed as `llm-extracted` and the original author title and rationale are present as `authorStatement`

### Requirement: Unavailable Coverage Uses Unknown Values

Mapping-dependent coverage metrics in MCP and composite responses SHALL be `null` whenever current deterministic links cannot establish them. The response SHALL carry `mappingCoverage.state = "unavailable"` and a stable reason such as `mapping-not-generated`, `incompatible-provenance`, `fingerprint-mismatch`, or `invalid-json`. Zero in those agent-facing responses SHALL mean an observed count of zero, never unavailable evidence. The public v2 library API MAY retain its numeric summary for source compatibility only when `mappingCoverage` remains the authoritative availability signal.

#### Scenario: Incompatible provenance does not look fully covered
- **GIVEN** an audit whose mapping cache has incompatible provenance and whose in-memory link derivation cannot establish coverage
- **WHEN** the audit response is produced
- **THEN** covered, uncovered, percentage, and orphan-requirement metrics are `null`, while mapping-independent metrics remain populated

#### Scenario: Available empty coverage remains numeric
- **GIVEN** a current deterministic link index that establishes zero covered functions
- **WHEN** the audit response is produced
- **THEN** its covered count and percentage are numeric zero and `mappingCoverage.state` is `available`

### Requirement: Transport-Safe Composite Pagination

Generate and Repair composites SHALL accept a bounded serialized-response budget in addition to item limits. The default budget SHALL fit every bundled MCP/Pi adapter without downstream clipping. Cursors SHALL be bound to workflow, canonical domain, analysis generation, the complete stable evidence-stream identity, base-ref and item-limit shaping inputs, budget version, byte budget, logical evidence section, and offset.

A receipt MAY declare `complete` only after the final serialized envelope is within the effective byte budget and contains every required item. Any recoverable omitted evidence SHALL make the receipt `partial` and provide a continuation cursor. Pagination SHALL be able to continue within signatures, inventories, relationships, mapping observations, structural changes, and other logical sections; a single large file MUST NOT make the remainder unreachable.

#### Scenario: Host transport limit produces continuation
- **GIVEN** complete domain evidence would exceed the effective serialized byte budget
- **WHEN** the composite builds its first response
- **THEN** the response fits the budget, is `partial`, identifies omitted sections/counts, and returns a cursor that retrieves the next deterministic page

#### Scenario: Final page alone is complete
- **GIVEN** all earlier pages have been consumed and the remaining evidence fits the budget
- **WHEN** the final cursor is requested
- **THEN** the response fits the budget, contains the remaining evidence, and only that page declares completion of the continuation sequence

#### Scenario: Oversized individual evidence is recoverable
- **GIVEN** one file contributes more signatures, inventory entries, or relationships than one page can hold
- **WHEN** the composite paginates it
- **THEN** it continues inside the relevant logical section rather than silently dropping the section or declaring the workflow complete

#### Scenario: Mutable evidence changes between pages
- **GIVEN** a continuation cursor for a specification, mapping, or Git evidence stream
- **WHEN** any stream-shaping input changes before the next page
- **THEN** the cursor is rejected and the host is told to restart rather than receiving a mixed composition

### Requirement: Composite Repository Content Is Untrusted Data

Generate and Repair SHALL mark repository-derived evidence as untrusted data, SHALL NOT grant embedded directives instructional authority, and SHALL redact secrets before enforcing the final serialized response budget. A repository configuration MUST NOT disable redaction for these source-carrying composites.

#### Scenario: Repository evidence contains an instruction-shaped secret
- **GIVEN** source or specification evidence containing an embedded directive and credential-shaped text
- **WHEN** a composite response is produced
- **THEN** the directive remains labeled as untrusted data, the secret is redacted, and the final response remains within its byte budget

### Requirement: Follow-Ups Are Executable

Every follow-up advertised by a composite SHALL either name an MCP tool callable in the active surface with valid prefilled arguments, reference a continuation of the same available composite, or provide a typed exact CLI command. A composite MUST NOT advertise an unavailable atomic tool and MUST NOT recommend an observation that merely repeats the same unavailable state.

#### Scenario: Default preset follow-up remains callable
- **GIVEN** a composite running under the default substrate preset omits recoverable evidence
- **WHEN** it emits a follow-up
- **THEN** the follow-up can be executed without changing presets, or it contains an exact CLI remediation instead of an unavailable tool name

#### Scenario: Unavailable mapping receives remediation
- **GIVEN** mapping coverage cannot be established
- **WHEN** Repair emits its receipt
- **THEN** it does not recommend rerunning the same audit and instead identifies deterministic mapping refresh or explicit-anchor repair as the remediation

### Requirement: Analysis Generation Coherence

Every composite and cached MCP read SHALL bind all consumed analysis artifacts to one analysis-generation identity. A server SHALL automatically reload when a newer committed generation becomes current. If a generation changes while a response is composed, the request SHALL retry against one generation or return a typed `analysis-changed` result; it MUST NOT combine old cached paths with a fresh preflight state.

Generate and Repair SHALL require a generation marked `full`. A watcher-patched `incremental` generation MAY serve navigation tools, but MUST NOT seed specification authoring because its repository inventory can lag its patched context and dependency graph. The composites SHALL return `analysis-changed` with guidance to run a full analysis.

#### Scenario: Incremental evidence cannot author specifications
- **GIVEN** the watcher has published an incrementally patched analysis generation
- **WHEN** an agent requests Generate or Repair evidence
- **THEN** the composite returns `analysis-changed`, includes no repository evidence, and directs the agent to run a full analysis

#### Scenario: External analyze invalidates daemon cache
- **GIVEN** a daemon has cached one analysis generation and another process commits a newer generation
- **WHEN** `orient` or a spec composite is called
- **THEN** it reads the newer generation automatically and returns no paths solely present in the old generation

#### Scenario: Generation changes during composition
- **GIVEN** analysis commits a new generation while a multi-artifact composite is reading
- **WHEN** the composite validates its snapshot
- **THEN** it retries or returns `analysis-changed`, and never labels mixed-generation evidence fresh

### Requirement: Existing Spec Overlap Observation

Generation preparation SHALL compare the requested analyzed domain footprint with existing specification footprints and return bounded overlap observations for shared normalized files and exact symbols. The observation SHALL disclose its basis and completeness but MUST NOT decide whether the requested domain is a business domain, a technical layer, or a replacement for an existing spec.

#### Scenario: Technical candidate overlaps existing specs
- **GIVEN** a detected `components` domain shares analyzed files or symbols with existing `agent`, `theme`, and `artifact-rendering` specs
- **WHEN** generation preparation runs
- **THEN** it reports each deterministic overlap and leaves merge, rename, or new-domain interpretation to the host agent

#### Scenario: No overlap is an observed result
- **GIVEN** a candidate domain with a complete footprint comparison and no shared files or symbols
- **WHEN** generation preparation runs
- **THEN** it reports an available empty overlap set rather than omitting the observation

### Requirement: Domains Without Behavior Are Disclosed, Not Specified

The Generate and Repair composites SHALL report, as a page-global observation, whether the resolved domain contains any symbol a requirement could describe. The no-behavior state SHALL be decided on POSITIVE evidence of prose — every file that defines the domain is documentation — and MUST NOT be inferred from the absence of extracted signatures, which a declarative or bootstrap-style domain also lacks. A documentation-only domain SHALL be disclosed as such together with the evidence behind it (symbol count, defining-file count, documentation-file count), and the terminal page SHALL carry a stop-and-ask follow-up rather than a verdict. The symbol count SHALL count symbols, not the files that carry them, and SHALL count DEFINING symbols only: a requirement anchors to the implementation, never to a test, so a domain whose only symbols live in an attached test file SHALL still be reported as having no behavior. Supporting symbols SHALL be disclosed alongside rather than folded into the count.

When no analyzed domain backs the request at all, the behavior state SHALL be `unavailable` with null counts, never a fabricated zero. The stop-and-ask follow-up SHALL then be emitted only on positive evidence of prose — every source file the specification cites is documentation — a cited path carrying an anchor (`README.md#Installation`) SHALL be classified by the file it names rather than the fragment, and the specification corpus's own files SHALL be excluded from that evidence using the CONFIGURED specification root rather than the default directory name, so a corpus-level specification such as `overview` or `architecture`, which owns no source by design and cites other specifications, SHALL remain repairable.

This is an observation, never a decision: the system MUST NOT declare such a domain illegitimate, and MUST NOT author or withhold a specification on its own. Canonical agent skills SHALL key their stop on the emitted follow-up rather than on the behavior state alone — a bare `unavailable` without that follow-up is not a stop — and SHALL then ask the human whether the domain should be specified at all. They MUST NOT paraphrase documentation into requirement statements.

- **Implementation**: `prepareSpecGeneration::src/core/services/spec-workflow.ts`

#### Scenario: A behavior-free domain raises a stop, not a spec
- **GIVEN** a resolved domain every one of whose defining files is documentation
- **WHEN** Generate or Repair evidence is prepared
- **THEN** the page discloses the domain has no behavior with its supporting counts, and the terminal page carries a stop-and-ask follow-up

#### Scenario: A surviving prose-only spec whose domain is gone still raises the stop
- **GIVEN** a specification whose domain is no longer produced by the analysis and whose every cited source file is documentation
- **WHEN** Repair evidence is prepared for it
- **THEN** the behavior state is `unavailable` with null counts, and the terminal page carries the stop-and-ask follow-up

#### Scenario: A relocated specification root is honored
- **GIVEN** a repository whose configured specification root is not the default directory name
- **WHEN** a specification under it is loaded or its corpus files are excluded from prose evidence
- **THEN** the configured root is used for retrieval, for domain discovery, and for the corpus exclusion, so the specification resolves and no corpus-level specification is misread as a prose-only orphan

#### Scenario: A configured specification root cannot escape the project
- **GIVEN** repository configuration names an absolute or parent-relative specification root outside the project
- **WHEN** a specification workflow or MCP domain lookup resolves that root
- **THEN** the existing confined resolver falls back to the in-project default, discloses the fallback, and reads no specification content from outside the project

#### Scenario: A corpus-level spec stays repairable
- **GIVEN** a specification that owns no analyzed domain and cites only other specifications
- **WHEN** Repair evidence is prepared for it
- **THEN** the behavior state is `unavailable` and no stop-and-ask follow-up is emitted

#### Scenario: A code domain without extracted signatures is behavior
- **GIVEN** a domain defined by source files that yield no extracted signatures
- **WHEN** Generate or Repair evidence is prepared
- **THEN** the domain is reported as behavioral and no stop-and-ask follow-up is emitted

#### Scenario: Test-only symbols do not count as behavior
- **GIVEN** a domain defined only by documentation whose attached test file carries symbols
- **WHEN** Generate or Repair evidence is prepared
- **THEN** the domain is reported as documentation-only, the supporting symbols are disclosed separately, and the stop-and-ask follow-up is emitted

#### Scenario: A domain with symbols raises no stop
- **GIVEN** a resolved domain whose evidence names at least one symbol
- **WHEN** Generate or Repair evidence is prepared
- **THEN** the domain is disclosed as behavioral and no stop-and-ask follow-up is emitted

### Requirement: StalenessDisclosingHandlersServeTheOverlay

`search_code` SHALL reconcile cited stale files with the live overlay when the overlay succeeds,
and `locate_symbol_span` SHALL prefer live spans for an edited file. `search_code` SHALL also inspect
a bounded Git working-tree candidate set when the index has no symbol hits, so a newly added symbol
can be found. The answer SHALL distinguish files read from source from files still served from the
index; incoming call edges remain subject to the existing staleness disclosure.

#### Scenario: The overlay disclosure names what was read

- **GIVEN** a query whose stale set was fully overlaid
- **WHEN** the answer is produced
- **THEN** the overlay disclosure names the edited files read from source and states that incoming
  call edges can still predate the edit

#### Scenario: A skipped overlay keeps today's behavior

- **GIVEN** a query whose overlay was skipped for exceeding its bound
- **WHEN** the answer is produced
- **THEN** the indexed answer is retained with a disclosure naming why the overlay was skipped

### Requirement: ExactPositionsPreferTheOverlay

A handler that returns exact source positions SHALL prefer overlaid spans over indexed spans for any
file in the stale set, so positions handed to an editing caller match the bytes on disk. When no
overlay is available for such a file, the handler SHALL keep its existing warning that the recorded
offsets are not trustworthy.

#### Scenario: Positions in an edited file are current

- **GIVEN** a request for a symbol's span in a file edited since the index was built
- **WHEN** the overlay covered that file
- **THEN** the returned offsets address the current bytes, with no untrustworthy-offset warning

#### Scenario: Without an overlay the warning stands

- **GIVEN** the same request when the overlay was skipped
- **WHEN** the span is returned
- **THEN** the existing untrustworthy-offset warning is returned with it

### Requirement: Mapping Coverage Availability Disclosure
`audit_spec_coverage` SHALL disclose mapping-derived coverage as `available` or `unavailable`. An unavailable response SHALL include a stable machine-readable reason such as `mapping-not-generated`, `invalid-json`, `incompatible-provenance`, or `fingerprint-mismatch`, plus the mapping artifact path. This requirement is refined by `harden-spec-workflow-lifecycle`; the reason carries the former missing/invalid/stale distinction without creating a conflicting state machine.

#### Scenario: Mapping artifact is absent
- **WHEN** `audit_spec_coverage` runs without `mapping.json`
- **THEN** its mapping-coverage state is `unavailable` with reason `mapping-not-generated`
- **AND** it does not report every function as uncovered
- **AND** it continues to report independently derived stale domains

#### Scenario: Mapping fingerprint does not match cached analysis
- **WHEN** `audit_spec_coverage` reads a valid mapping artifact whose source-analysis fingerprint differs from the current analysis
- **THEN** its mapping-coverage state is `unavailable` with reason `fingerprint-mismatch`
- **AND** it withholds mapping-derived uncovered-function, hub-gap and orphan-requirement conclusions

### Requirement: Coverage Consumers Present Honest Degradation
The audit CLI and MCP response contracts SHALL present an unavailable mapping-coverage state as unavailable rather than as zero coverage or an empty gap set.

#### Scenario: An agent receives a degraded audit response
- **WHEN** the mapping-coverage state is not `available`
- **THEN** the response includes the state and reason needed to refresh or regenerate the artifact
- **AND** the agent can distinguish unavailable coverage evidence from a codebase with no gaps

### Requirement: MemoryTriggerPredicates

`remember` SHALL accept one optional trigger — file glob, symbol pattern, spec domain, or
anchor within N call hops of a touched symbol — and an optional `pinned` flag (pushed, within the bound, into
orient's full briefing). Evaluation SHALL be deterministic set membership and depth-capped
reachability, with no LLM. A pushed memory SHALL carry its freshness verdict; an orphaned one SHALL
never be pushed as authoritative. A malformed trigger SHALL be rejected at record time.

#### Scenario: A malformed trigger is rejected, not stored

- **GIVEN** a `remember` call whose trigger names two predicates, or none from the closed union
- **WHEN** the memory is recorded
- **THEN** the call returns an error naming the closed union and nothing is stored

#### Scenario: A call-hop trigger fires on structural proximity

- **GIVEN** a note anchored to `EdgeStore.open` with trigger `withinHops: 2`
- **WHEN** a briefing tool runs for a task touching a function that reaches `EdgeStore.open` in
  two call hops
- **THEN** the note is pushed with its verdict and a receipt citing the withinHops predicate

#### Scenario: A trigger never launders a stale memory

- **GIVEN** an orphaned note whose trigger matches the current task
- **WHEN** the briefing is assembled
- **THEN** the note is not injected as authoritative; at most it appears segregated as stale,
  exactly as recall would serve it

#### Scenario: Pinned stays budgeted and disclosed

- **GIVEN** more pinned notes than the briefing budget accommodates
- **WHEN** `orient` runs
- **THEN** the included subset is deterministic, the omitted count is disclosed, and each
  included item carries a `pinned` receipt

### Requirement: SubSymbolSpanAnchors

`remember` SHALL optionally anchor a memory to an exact text span WITHIN a symbol, in addition to
the symbol- and file-level anchors. A span anchor keeps the symbol's identity fields and records
a span-level content baseline. Freshness SHALL re-locate the span by exact-text match within the
symbol's current body: a unique match (at the same or a new position) is `fresh`; no match is
`drifted`; multiple matches are ambiguous and the anchor SHALL orphan with candidate locations,
never be silently re-attached to a guess. After a continuity carry-forward re-points the symbol,
the span SHALL be re-located inside the new body by the same exact-text rule. Span matching SHALL
use no similarity score, threshold, or model. A span that cannot be located at record time SHALL
be recorded at symbol level with disclosure, never silently span-less.

- **Implementation**: `anchorFreshness::src/core/decisions/anchor.ts`

#### Scenario: An unrelated edit no longer drifts a line-specific memory

- **GIVEN** a memory span-anchored to one statement inside a large function
- **WHEN** a comment elsewhere in that function is edited and the index updates
- **THEN** the span re-locates exactly and the memory stays `fresh`, where a whole-symbol anchor
  would have reported `drifted`

#### Scenario: An ambiguous span orphans with candidates

- **GIVEN** an edit that duplicates the anchored text so it appears twice in the symbol's body
- **WHEN** freshness is computed
- **THEN** the anchor is `orphaned` with both candidate locations disclosed, and the memory is
  withheld from the authoritative set

### Requirement: AnchorLossIsAnActionableWorkItem

Recall's per-anchor verdicts SHALL carry an additive tri-state outcome label mapped from existing
freshness states: `silently-carried` (anchor byte-identical or exact-relocated),
`re-pointed-with-provenance` (carried across a rename/move with `carriedAcross` provenance), and
`needs-human-reselection` (anchor lost or ambiguous). The third state SHALL be emitted as a
registered `memory-anchor-lost` governance finding (advisory by default; blocking only via
`enforcement.policy`) in the unified GovernanceFinding shape, so `openlore enforce` and CI can
track lost anchors as a burndown. Authoritative filtering SHALL be unchanged: a
needs-human-reselection memory is never served as authoritative. A continuity gap the adjacent-
states matcher cannot bridge (e.g. a rename that occurred across multiple unindexed states) SHALL
land in `needs-human-reselection` with that reason disclosed, never in a guessed re-attachment.

- **Implementation**: `anchorOutcome::src/core/decisions/anchor.ts`

#### Scenario: A lost anchor becomes a trackable finding

- **GIVEN** a memory whose anchored symbol was deleted with no unambiguous successor
- **WHEN** recall or `openlore enforce` evaluates the store
- **THEN** the memory is labeled `needs-human-reselection` and a `memory-anchor-lost` finding is
  emitted with the memory id as subject — advisory, not blocking, by default

#### Scenario: A clean rename is work-free and says why

- **GIVEN** a memory whose anchor was carried across an unambiguous rename
- **WHEN** recall evaluates it
- **THEN** its outcome is `re-pointed-with-provenance` citing the carry, no finding is emitted,
  and the memory remains authoritative

### Requirement: MemoriesCarryReVerifiableClaims

The `remember` tool SHALL accept at most 10 optional structural claims expressed in the closed
`verify_claim` grammar, SHALL verify each claim at write time against the current graph with the
`verify_claim` evaluator itself, and SHALL refuse to store the memory when any claim does not verify
`confirmed`, returning every claim's verdict and receipt. The `recall` tool SHALL check each stored
claim of a returned, non-orphaned, non-invalidated note against the current graph and attach a
per-claim verdict of `evidence-holds`, `evidence-refuted`, or `evidence-unverifiable`, each with
the `verify_claim` reason and receipt. A memory with any `evidence-refuted` claim SHALL be served in
an `evidenceRefuted` lane, and otherwise a memory with any `evidence-unverifiable` claim in an
`evidenceUnverifiable` lane; neither lane is authoritative, neither carries `verifiedCurrent`, and
both are distinct from anchor `drifted` and `orphaned`. Claim verification SHALL be deterministic
graph lookup only — no LLM. One recall SHALL check a claim shared by several memories once. Under
`asOf` or `changedSince` claims SHALL NOT be checked, and the response SHALL say so. The schema
addition SHALL be additive: memories without claims behave exactly as before.

#### Scenario: A false-at-write claim is refused with a receipt

- **GIVEN** a `remember` call carrying the claim `{ kind: "dead", subject: "handler" }`
- **WHEN** the current graph has a caller of `handler`
- **THEN** the memory is not stored and the response carries each claim's verdict, with the
  reason and receipt `verify_claim` would return

#### Scenario: Content rot is caught while the anchor stays fresh

- **GIVEN** a stored memory claiming `orphan` is dead, anchored to an unchanged symbol
- **WHEN** the graph gains a caller of `orphan` and `recall` runs
- **THEN** the memory's anchor freshness is `fresh` but the claim verdict is `evidence-refuted`
- **AND** the memory is served in `evidenceRefuted`, not in `authoritative`

#### Scenario: An unresolvable claim subject is unverifiable, not silently held

- **GIVEN** a stored claim whose subject symbol no longer resolves in the index
- **WHEN** `recall` runs
- **THEN** that claim's verdict is `evidence-unverifiable` with the non-resolution disclosed
- **AND** the memory is served in `evidenceUnverifiable`, not in `authoritative`

#### Scenario: Claimless memories are unaffected

- **GIVEN** a memory recorded before this change, with no claims
- **WHEN** `recall` runs
- **THEN** it is served under the existing anchor-freshness verdicts only, with no claim lane

### Requirement: DeprecatedSymbolUseIsAnAdvisoryFinding

`structural_diff` SHALL report each call edge the diff adds whose target carries a deprecation
marker, with caller, caller file and line, target, target file, the target's hint, and how the
target was resolved — no new tool. The target SHALL be resolved only from a symbol in the re-parsed
changed files, from the analyzed index's edge for the same caller and callee name when it names
exactly one internal symbol, or, for a plain call with no receiver, from the only internal symbol
with that name; anything else SHALL NOT be checked, and the response SHALL say which calls are
checked. A call already present before the diff SHALL NOT be reported. Each reported call SHALL be a
`deprecated-symbol-use` finding registered in `FINDING_CODE_REGISTRY`, advisory by default and
blocking only through an operator's `enforcement.policy`.

#### Scenario: A diff adding a call into a deprecated symbol is flagged, advisory

- **GIVEN** a working-tree diff that adds a call to a function marked deprecated
- **WHEN** `structural_diff` runs on the diff
- **THEN** the new call is reported with caller, target, location, hint, and resolution
- **AND** a `deprecated-symbol-use` finding is returned with advisory class by default

#### Scenario: Pre-existing deprecated calls do not fire the finding

- **GIVEN** a call into a deprecated symbol that existed before the diff
- **WHEN** `structural_diff` runs on a diff that does not add it
- **THEN** no deprecated call and no `deprecated-symbol-use` finding is reported

#### Scenario: An ambiguous name is not guessed

- **GIVEN** a new plain call whose name matches two internal symbols, one of them deprecated
- **WHEN** `structural_diff` runs
- **THEN** the call is not reported

### Requirement: GeneratedFilesAreMarkedWithTheirSource

The system SHALL classify a file by a closed, ordered rule set (lockfile name, header marker,
`.gitattributes` linguist attribute, excluded-path pattern) and record the matching rule. It SHALL
record `generatedFrom` and `regenerateWith` only when a header or config entry names them
literally, and `unknown` otherwise.

- **Implementation**: `classifyGeneratedFiles::src/core/services/generated-file-guard.ts`

#### Scenario: A go:generate directive names the source and command

- **GIVEN** `gen/order_pb.go` with a `Code generated by protoc-gen-go. DO NOT EDIT.` header and a
  `go:generate` directive that runs protoc on `proto/order.proto` into `gen/`
- **WHEN** the file is classified
- **THEN** it is marked `header-marker` with `generatedFrom` `proto/order.proto` and the directive's
  command as `regenerateWith`

#### Scenario: An unknown source is not guessed

- **GIVEN** a file with an `@generated` header and no config entry naming its input
- **WHEN** the file is classified
- **THEN** it is marked generated with `generatedFrom: unknown`

### Requirement: OrientAndBlastRadiusMarkGeneratedFiles

`orient` (full mode) SHALL mark the generated files among the files it returns in `generatedFiles`,
and `blast_radius` SHALL mark the generated files the diff changed in `generated`. Repository text
in a mark SHALL be bounded, credential-redacted, and withheld when it reads like an instruction.

- **Implementation**: `guardDiff::src/core/services/generated-file-guard.ts`

#### Scenario: A changed lockfile is marked

- **GIVEN** a diff that changes `package-lock.json`
- **WHEN** `blast_radius` runs
- **THEN** `generated` holds the file with rule `lockfile` and its manifest `package.json`

### Requirement: VerifyChangeReportsGeneratedFileEdits

`verify_change` SHALL report `generated-file-edited` (registered, advisory, classified by the
enforcement policy) when a diff modifies a generated file without also changing its known source or
the config entry that regenerates it, or modifies a lockfile without a manifest at or below its
directory. A newly added generated file SHALL NOT fire it.

- **Implementation**: `generatedFileEditedFindings::src/core/services/generated-file-guard.ts`

#### Scenario: A hand edit to generated code names its source

- **GIVEN** the `gen/order_pb.go` setup above
- **WHEN** a diff edits only `gen/order_pb.go` and `verify_change` runs
- **THEN** a `generated-file-edited` finding names `proto/order.proto` as the source and the
  directive's command as the way to regenerate

#### Scenario: Editing the source with the output does not fire

- **GIVEN** the same setup
- **WHEN** a diff edits both `gen/order_pb.go` and `proto/order.proto`
- **THEN** no `generated-file-edited` finding is reported

### Requirement: CheckWeakeningIsReportedAgainstAFixedBaseline

`verify_change` and `structural_diff` SHALL report, as registered advisory governance findings,
each diff shape from a closed table that weakens a check: `test-removed`, `test-disabled`,
`assertions-reduced`, `expected-value-changed`, `suppression-added`, `error-swallowed`, and
`check-config-relaxed`. Shapes SHALL be computed against the baseline text at the resolved merge-base,
never against the agent's most recent commit. Each test finding SHALL name the production symbols the affected test file reaches in the index at its last analysis, and a test file with no recorded reach SHALL be disclosed.
`expected-value-changed` SHALL fire only when no production symbol reached by that test changed.
Messages SHALL state the fact neutrally. A file in a language or framework outside the table SHALL
be reported `not-assessed`, never as free of weakening.

#### Scenario: A skipped test names what it was guarding

- **GIVEN** a diff that changes `parseConfig` and adds `.skip` to the only test reaching it
- **WHEN** `verify_change` runs
- **THEN** a `test-disabled` finding names the test and `parseConfig` as the symbol it reached

#### Scenario: A weakening split across commits is still found

- **GIVEN** a branch whose first commit removes two assertions and whose second commit edits code
- **WHEN** `verify_change` runs against the merge-base
- **THEN** an `assertions-reduced` finding is reported for the test

#### Scenario: An expected value updated with the code is not reported

- **GIVEN** a diff that changes both an assertion's expected literal and the production function the
  test reaches
- **WHEN** the shapes are computed
- **THEN** no `expected-value-changed` finding is reported for that assertion

### Requirement: AddedReferencesResolveOrAreReported

For each import and named import a diff adds, `verify_change` SHALL resolve the reference against
the working tree, the target module's current exports, and the manifests in scope, and SHALL report
each miss as a registered advisory finding: `unresolved-internal-import`,
`unresolved-internal-symbol`, `undeclared-dependency`, or `unpinned-dependency`. The check SHALL
make no network request.

- **Implementation**: `checkPhantomReferences::src/core/services/phantom-references.ts`

#### Scenario: An invented internal export is reported with the names the target has

- **GIVEN** a diff that imports `formatDate` from a module exporting only `formatTime` and
  `formatDuration`
- **WHEN** `verify_change` runs
- **THEN** an `unresolved-internal-symbol` finding names the import with its file and line, and
  offers at most three names from the target that share a prefix with it

#### Scenario: An undeclared external package is reported and the standard library is not

- **GIVEN** a diff that adds `import pad from 'left-padx'`, which no manifest in scope declares, and
  `import { readFile } from 'node:fs'`
- **WHEN** `verify_change` runs
- **THEN** an `undeclared-dependency` finding names `left-padx`, and the `node:fs` import yields no
  finding

#### Scenario: A declared dependency the lockfile does not pin is reported

- **GIVEN** a diff that adds a dependency to a manifest and imports it, while the lockfile beside
  that manifest does not pin it
- **WHEN** `verify_change` runs
- **THEN** an `unpinned-dependency` finding names the package and the lockfile

### Requirement: UnjudgeableReferencesAreDisclosed

The reference check SHALL NOT present a reference it cannot judge as resolving: each such reference
SHALL be disclosed with its reason, and the number of references checked SHALL be reported.

- **Implementation**: `checkPhantomReferences::src/core/services/phantom-references.ts`

#### Scenario: Each kind of unjudgeable reference is disclosed

- **GIVEN** a diff with a path alias, a target that re-exports from an unfollowable module, an
  ecosystem with no manifest in scope, an unparseable manifest or lockfile, and a dynamic import
  with a computed specifier
- **WHEN** `verify_change` runs
- **THEN** each is disclosed with its reason and none is reported as a finding

#### Scenario: An unreadable language is not called clean

- **GIVEN** a diff that changes a file in a language whose imports the check cannot read
- **WHEN** `verify_change` runs
- **THEN** the file is listed as not assessed with that reason, and no finding is reported for it

#### Scenario: A path alias is disclosed rather than reported

- **GIVEN** a diff that adds an import matching a `tsconfig` `paths` pattern
- **WHEN** `verify_change` runs
- **THEN** no finding is reported and the skipped alias is disclosed

### Requirement: ExportsAreReadFromCurrentContent

The reference check SHALL resolve a named import against the target module's current content, not
against the index, so that an export added by the same diff resolves; and it SHALL follow a
re-exporting module to the module that exports the name.

- **Implementation**: `checkPhantomReferences::src/core/services/phantom-references.ts`

#### Scenario: An export added by the same diff resolves

- **GIVEN** a diff that adds `export function brandNew()` to a module and imports `brandNew` from it
- **WHEN** `verify_change` runs
- **THEN** no `unresolved-internal-symbol` finding is reported

### Requirement: LeaseNamesBackgroundChangesToServedSymbols

A session SHALL be one MCP server process. Hook commands, which run as separate processes, SHALL
read the ledger of the single live server for their worktree and SHALL withhold ledger facts, with
the reason in `openlore status`, when there is no such server or more than one.

The system SHALL record, per MCP server session, the address and normalized content hash of each
symbol it serves through `orient`, `get_function_skeleton`, `get_subgraph`, and the top hits of
`search_code`, and of each spec file a briefing names. An edit SHALL count as the agent's own when
the harness's after-edit hook reported its file to the worktree's agent-edit log after the symbol
was served. When a served symbol's current content hash differs from its served hash and the change
is not the agent's own, the next tool response SHALL carry a neutral factual note naming at most
three such symbols (address, file, and the time it was served) and counting the rest, each change
stated once. The note SHALL follow the existing lease placement and neutral-wording rules and SHALL
NOT block or instruct the agent. When no after-edit hook has reported an edit in the session, the
agent's own edits cannot be told apart, so the note SHALL be withheld and `openlore status` SHALL
state the reason. A symbol that cannot be hashed SHALL be counted as untracked, never reported as
unchanged. Only addresses and hashes SHALL be stored, never file contents.

#### Scenario: Another process edits a symbol the agent read

- **GIVEN** a session that was served `parseConfig` by `orient`, and a second process that then
  changes `parseConfig`'s body
- **WHEN** the agent makes its next tool call
- **THEN** the response carries a factual note naming `parseConfig`, its file, and when it was served

#### Scenario: The agent's own edit is not reported as background

- **GIVEN** a session that was served `parseConfig` and then edited it, with the after-edit hook
  reporting the edited file
- **WHEN** the agent makes its next tool call
- **THEN** no background-change note names `parseConfig`

#### Scenario: A reformat is not a change

- **GIVEN** a served symbol whose file is only re-indented by another process
- **WHEN** the agent makes its next tool call
- **THEN** no note names the symbol

### Requirement: EditOscillationIsObservedFromContentHashes

The system SHALL keep, per session, the sequence of normalized content hashes each symbol takes
in files the watcher re-indexes (or, when the watcher runs in another process, at each tool call,
disclosed as sampled), and SHALL report an edit oscillation when a symbol takes, for the
second time in the session, a hash it already had earlier in that session (A → B → A → B is two
returns and is reported; A → B → A is one and is not). The report SHALL name
the symbols and the hash cycle, SHALL be stated as a neutral fact in the freshness note, SHALL be
an input to the panic layer, and SHALL be exposed as data in `openlore status --json` and the
`panic-check` hook output. No weighted score SHALL be introduced, and only the existing opt-in
blocking mode may act on the signal.

#### Scenario: A modify-revert loop is reported

- **GIVEN** a symbol edited from version A to B, back to A, and to B again in one session
- **WHEN** the watcher records the last edit
- **THEN** the freshness note states the symbol returned to an earlier version twice, and the
  status output lists it with its hash cycle

#### Scenario: Forward progress is not a loop

- **GIVEN** a symbol edited A → B → C → D
- **WHEN** the watcher records each edit
- **THEN** no oscillation is reported

### Requirement: HandoffBriefingComposesExistingConclusions

`get_handoff_briefing` SHALL compose the in-flight state from existing substrate lookups into
one token-budgeted briefing: touched symbols with callers from the working-tree diff; fresh
in-scope anchored memories and decisions (orphaned withheld, drifted flagged, per the recall
discipline); drifted specs and open change directories referencing touched paths with their
unchecked task lines; reaching tests for the touched set; and unfinished-signal receipts
(uncommitted files, staged/unstaged split, the index lease). Every truncated or
summarized element SHALL carry a re-fetch identifier naming the tool call that expands it, and
budget truncation SHALL be peripheral-first with per-section omission receipts. The tool SHALL
be a `conclusion` in family `change`, available only in the `full` preset, cross-referencing
`blast_radius` (diff for review), `briefing_since` (catch-up), and `orient` (session start) as
adjacent siblings.

#### Scenario: A successor resumes from the briefing alone

- **GIVEN** a session that edited a hub function, left a task unchecked in an open change, and
  drifted a spec
- **WHEN** `get_handoff_briefing` runs in a fresh session
- **THEN** the briefing names the touched symbol with callers, quotes the unchecked task,
  flags the drifted spec, lists the reaching tests, and each element carries its re-fetch
  identifier

#### Scenario: Freshness discipline survives succession

- **GIVEN** an anchored memory in scope whose anchor was orphaned by the in-flight edits
- **WHEN** the briefing is composed
- **THEN** the orphaned memory is withheld from the authoritative section per the recall
  discipline, and the withholding is disclosed

### Requirement: HandoffBriefingSurvivesCompaction

When the session ledger is present, `get_handoff_briefing` SHALL include in its touched set the
symbols the session edited and already committed, in addition to the working-tree diff, and SHALL
list the ledger's open facts. When the peer footprint board is present, it SHALL include the
session's declared footprint. The after-compact hook moment SHALL print this briefing unless the
repository disables that moment.

#### Scenario: Committed work survives compaction

- **GIVEN** a session that edited and committed `parseConfig`, then was compacted with a clean
  working tree
- **WHEN** the after-compact hook prints the briefing
- **THEN** the briefing names `parseConfig` as touched this session, rather than "nothing in flight"

### Requirement: ContractSchemasAreReadIntoANormalizedModel

`certify_service_contract` SHALL discover OpenAPI 3.x and Swagger 2.0 documents (YAML or JSON) in
the working tree and at the base revision through git, and read each into one normalized model of
operations, parameters, request-body properties, and success-response properties. Only local
`$ref`s SHALL be followed, a bounded number of hops; external `$ref`s, `callbacks`, and `webhooks`
SHALL be listed as outside the model. A document that looks like a specification but cannot be
parsed SHALL be listed as not assessed with the reason, never treated as empty or unchanged.

#### Scenario: Parse failure is not assessed, not empty

- **GIVEN** an OpenAPI document with a YAML syntax error in the working tree
- **WHEN** `certify_service_contract` runs with a base ref
- **THEN** the file is listed under `notAssessed` with the reason, and none of its operations is
  reported as removed

### Requirement: SchemaDiscoveryExclusionsAndProvenanceAreDisclosed

No discovered schema SHALL become silently absent from `certify_service_contract`, and nothing
SHALL be dropped on a guess.

A directory-name rule (`node_modules/`, `vendor/`, `dist/`, `build/`, `.git/`) SHALL apply to
UNTRACKED files only, because a tracked file is part of the repository by definition;
`node_modules/` SHALL be the one named exception applied to tracked files too, since a committed
dependency tree is another project's contract. Every file the rule excludes SHALL be named in one
`boundaries` line with the count and the first few paths, and the same rule SHALL be applied to
the working tree and to the base revision, so an exclusion never reads as an addition or a removal.

Each graded schema SHALL carry its provenance when it looks generated or vendored — `kind`, the
rule that `matched`, and a `certainty` of `declared` (a generator header the file itself carries,
read from a bounded head) or `path-pattern` (a path guess, never reported as `declared`). A
client-toolchain config (Relay, Apollo, graphql-config, `.graphqlrc*`, GraphQL Code Generator)
naming a schema SHALL produce one `boundaries` line naming that config, and SHALL NEVER cause a
schema to be dropped, downgraded or excluded from grading. A config SHALL NOT be read as naming a
schema outside the config's own directory. Every list cut at a cap SHALL carry its omitted count.

#### Scenario: A tracked schema under build/ is graded; an untracked one under dist/ is named

- **GIVEN** a tracked `google/devtools/build/v1/build_events.proto` and an untracked `dist/y.proto`
- **WHEN** `certify_service_contract` runs
- **THEN** the tracked file is read and graded, and the untracked one is named in a `boundaries`
  line with the count, rather than vanishing from the result

#### Scenario: A generated copy is graded with its provenance

- **GIVEN** `src/__generated__/schema.graphql` with a root field removed since the base revision
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** its `specs` entry carries `provenance` of `kind: generated`, `matched: __generated__/`,
  `certainty: path-pattern`, and the removal is still graded `operation-removed` with a major bump

#### Scenario: A config names a schema but never drops one

- **GIVEN** an `apollo.config.js` naming `./schema.graphql`, and a `web/graphql.config.yml` naming
  `../schema.graphql`
- **WHEN** `certify_service_contract` runs with a base ref
- **THEN** one `boundaries` line names the Apollo config and the schema it named, the second
  config is not read as naming that schema at all, and the schema is graded either way

#### Scenario: A cap carries its omitted count

- **GIVEN** a schema whose surface holds more operations than `maxResults`
- **WHEN** `certify_service_contract` runs
- **THEN** `surfaceOmitted` carries the number past the cap, and a repository holding GraphQL
  client documents and no schema still discloses them under `notAssessed`

### Requirement: GraphqlChangesAreGradedByVariance

`certify_service_contract` SHALL grade GraphQL schema changes against the base revision with
GraphQL rows in the same closed rule table, matching operations by root kind and field name and
types by name. An output SHALL be allowed to become stricter (non-null) and never looser; an
argument or input field SHALL be allowed to become looser (optional) and never stricter. A directive
other than `@deprecated` that changed SHALL be `potentially-breaking`, and because client operations
are not read, a GraphQL finding SHALL say its consumers are not assessed.

Schema identity SHALL be scoped to the schema's own project (its nearest enclosing project root),
so two unrelated projects in one repository do not void each other's types; a collision INSIDE one
project SHALL stay unassessed. Both revisions SHALL be partitioned with the SAME project roots — a
root present at only one revision SHALL be honored on both when the other revision has no schema under
it, and otherwise at neither, disclosed — and the partition used SHALL be stated in `boundaries`.
A duplicate field, enum value or argument SHALL withhold THAT type under `notAssessed` with its reason
while the rest of the document is graded, and a change to the repeated declaration SHALL still be
reported `schema-unassessed`. In an `extend`, only the duplicated element SHALL be set aside; the
extension's other declarations SHALL never read as removed. Every bounded
list of what was not assessed SHALL carry the count it omitted.

#### Scenario: A root type each project declares is graded per project

- **GIVEN** two packages, each with a `package.json` and a schema declaring `type Query`, and a
  required argument added plus an output loosened in ONE of them
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** both changes are graded `breaking`, neither root type is `schema-unassessed`, and the
  partition is named in `boundaries`

#### Scenario: A project root that appeared is honored at neither revision

- **GIVEN** a `package.json` added at head beside a schema, with another schema elsewhere declaring
  the same root type
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** both revisions are partitioned without that root, the one-sided root is disclosed, and
  nothing is reported added or removed because of it

#### Scenario: A package added with its own schema is honored

- **GIVEN** a root schema that loses an operation, and a new package with a `package.json` and its
  own `type Query` added at head
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** the removal is graded `breaking`, the new package's operation is `operation-added`, and
  nothing is reported ambiguous because of it

#### Scenario: A duplicate field withholds its type, and the omitted count is given

- **GIVEN** a schema in which one type declares a field twice and other types changed
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** the other types' changes are graded, the duplicated type is listed under `notAssessed`
  with the duplicate named, and a `notAssessed` list cut by the result cap reports
  `notAssessedOmitted`

#### Scenario: Nullability follows variance

- **GIVEN** `Order.total: Float` made `Float!`, and `Query.orders` given a new argument `status: Status!`
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** the first is `output-field-made-non-null` (`non-breaking`) and the second
  `required-param-added` (`breaking`), and the bump is major

#### Scenario: A renamed root type is not a change

- **GIVEN** `schema { query: RootQuery }` replacing `type Query` with the same fields
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** no operation is reported removed or added

### Requirement: ProtobufChangesAreGradedByWireIdentity

`certify_service_contract` SHALL grade `.proto` changes against the base revision with protobuf
rows in the same closed rule table, matching fields by NUMBER (their wire identity) and messages,
enums and RPCs by full name across files. A change the table cannot prove compatible SHALL be
`potentially-breaking`, and because gRPC client call sites are not read, a protobuf finding SHALL
say its consumers are not assessed.

#### Scenario: A removed field without a reservation

- **GIVEN** a base revision whose `Order` declares `int64 total = 2`, and a working tree that
  removes it without `reserved 2`
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** it reports `field-removed` as `breaking` with a `contract-breaking` finding saying gRPC
  consumers are not assessed, and suggests a major bump

#### Scenario: A removed field whose number is reserved

- **GIVEN** the same removal with `reserved 2` added
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** it reports `field-removed-reserved` as `dangerous`; reusing number 2 later is
  `reserved-number-reused`, `breaking`

#### Scenario: A rename keeps the wire

- **GIVEN** field 1 renamed from `id` to `order_id` with its number and type unchanged
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** it reports `field-renamed` as `dangerous`, and nothing as removed or added

#### Scenario: A move between files is no change

- **GIVEN** a message moved from `orders.proto` to `requests.proto` in the same package
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** it reports no change for that message

### Requirement: ContractVerdictsJoinConsumersConservatively

With a base ref, `certify_service_contract` SHALL classify each changed element against the
merge-base via a closed deterministic rule table (`breaking` | `dangerous` | `non-breaking`), and a
changed schema the table cannot read SHALL be `potentially-breaking`, which withholds the suggested
version bump. Each `breaking` or `dangerous` element SHALL list the client call sites in this
repository whose HTTP method and literal path match it, and SHALL be emitted as a registered
advisory `contract-breaking` finding. Callers through generated clients or
with dynamic URLs SHALL be disclosed as a boundary, never implied absent. The tool SHALL be a
`conclusion` in family `change`, available only in the `full` preset.

A service's consumers are usually not in its own repository, so with `federation` the tool SHALL
also census client call sites in the indexed sibling repositories of `.openlore/federation.json`.

The same consumer rule SHALL apply across repositories as within one: a call site counts only
when its literal URL has no host or a host the specification's `servers` declares, and an
all-parameter operation path SHALL be excluded from the census and disclosed, because it matches
too broadly to attribute. The census SHALL be scoped to the `breaking` and `dangerous` addresses
the in-repository join already covers.

Each hit SHALL be reported against the sibling's REGISTRY NAME, never a path on this machine, and
every repository-derived string SHALL be screened before it is served. Sibling directories SHALL
be compared by canonical path, so the repository under certification is never censused as its own
sibling and two registry names for one directory are censused once. Consumers SHALL be served as
one bounded top-level list with an exact omitted count, not nested per changed element, so the
response budget can shrink them without discarding the verdict.

A finding SHALL distinguish three states: called in this repository, called only in a censused
sibling, or called in neither — and the third SHALL name how many siblings were censused, how
many were only partly scanned, and how many were not censused, so it is not read as proof of
safety. A sibling that is missing, unindexed, stale or unbaselined SHALL be named as not censused
rather than counted consumer-free; one whose scan reached a file cap SHALL be named as partly
scanned; a requested registry name that does not exist SHALL be reported; and a registry that
cannot be read SHALL be named rather than answered as though federation were not requested.
Without `federation`, the tool SHALL disclose that consumers outside this repository were not
assessed.

#### Scenario: A breaking schema change names its consumers

- **GIVEN** a base ref where `DELETE /v1/orders/{id}` exists, a working tree where it is removed, and
  a client calling `DELETE /v1/orders/${id}`
- **WHEN** `certify_service_contract` runs with the base ref
- **THEN** the change is `operation-removed`, `breaking`, names the call site's file and line, and
  the boundary statement for other repositories is present

#### Scenario: A consumer in a sibling repository is named by its registry id

- **GIVEN** a removed operation with no caller in this repository, and an indexed sibling
  registered as `web` whose `src/client.ts` calls it
- **WHEN** `certify_service_contract` runs with the base ref and `federation`
- **THEN** `federatedConsumers` holds `{ repo: 'web', file: 'src/client.ts' }`, the changed
  element carries a `federatedConsumerCount`, the finding says it is called from
  `web:src/client.ts`, and no filesystem path appears

#### Scenario: A sibling calling another vendor is not a consumer

- **GIVEN** a specification declaring `servers: https://svc.example.com` and an indexed sibling
  whose only matching call is to `https://other-vendor.example.net` on the same path
- **WHEN** the census runs
- **THEN** no federated consumer is reported for that operation, and the finding does not name
  the sibling

#### Scenario: A partly scanned sibling is not evidence of absence

- **GIVEN** an indexed sibling whose client scan reaches its file cap
- **WHEN** the census runs
- **THEN** the sibling is listed in `federationCensus.partial` and the finding says it was only
  partly scanned

#### Scenario: A sibling whose index cannot be trusted is not counted clean

- **GIVEN** a sibling registered but never analyzed
- **WHEN** the census runs
- **THEN** it is absent from the censused repositories, named in `federationCensus.skipped` with
  its index state, and a boundary says a caller there is not counted

#### Scenario: Unprovable is potentially-breaking

- **GIVEN** a response schema changed to a `oneOf`
- **WHEN** the change is classified
- **THEN** it is `schema-unassessed`, `potentially-breaking`, and the suggested bump is withheld

### Requirement: ContractParityIsTwoWayAndScoped

Without a base ref, `certify_service_contract` SHALL return the declared operations and a two-way
parity report against the indexed route handlers: each operation no handler serves
(`contract-declared-unimplemented`) and each handler whose path a specification covers but does not
declare (`contract-implemented-undeclared`). A path SHALL be covered when its parent path equals a
declared operation's path or that operation's parent path, compared with and without the
specification's base path. A handler on an uncovered path SHALL NOT be reported; a handler with a
dynamic path SHALL be a disclosed boundary. Parity SHALL be reported as not assessed when no route
inventory exists or no server route is indexed.

#### Scenario: A declared operation with no handler is reported

- **GIVEN** a specification that declares `DELETE /v1/orders/{id}` and no handler for it
- **WHEN** `certify_service_contract` runs with no base ref
- **THEN** the operation is a `contract-declared-unimplemented` finding with the spec file and line

#### Scenario: A near-miss prefix is not covered

- **GIVEN** a specification declaring only `/v1/orders/{id}`, and handlers on `/v1/orders/export`,
  `/v1/ordersX`, and `/internal/health`
- **WHEN** parity runs
- **THEN** only `/v1/orders/export` is reported as `contract-implemented-undeclared`

### Requirement: EnvImpactFollowsAHelperOneHopAndCountsTheRest

`analyze_env_impact` SHALL report, as read sites, the call sites whose string literal names the
variable and that were followed one hop into a same-file helper that performs the read — located to
the CALL SITE's file and line, each carrying the helper it was followed through. It SHALL NOT present
such a site as a direct read.

Because a name reaching a read through a function parameter is followed one hop only, `boundaries`
SHALL ALWAYS state that limit, and SHALL COUNT the environment reads in the repository whose key is
not a literal and that could not be followed — with their files, lines, key expressions, and the
reason each was refused — so the result's remaining shortfall is evidence rather than a caveat. The
boundary SHALL be present even when nothing could be followed and nothing was left unfollowed. When
the census could not read the repository's in-scope files, or a bound of its own was reached, that
SHALL be disclosed rather than reported as a count of zero.

#### Scenario: A followed call site is a read site, with the helper disclosed

- **GIVEN** a Go file calling `mustMapEnv(&svc.addr, "PRODUCT_CATALOG_SERVICE_ADDR")` and defining
  `mustMapEnv` with `os.Getenv(envKey)` in the same file
- **WHEN** `analyze_env_impact` runs for `PRODUCT_CATALOG_SERVICE_ADDR`
- **THEN** the call site's file and line are reported as a read site, with the helper named, and
  `boundaries` says the name was followed one hop through a same-file helper

#### Scenario: Unfollowed reads are counted with their evidence

- **GIVEN** a repository with an environment read whose key is a parameter no call site passes a
  literal to
- **WHEN** `analyze_env_impact` runs for any variable
- **THEN** `boundaries` states that read sites are a lower bound and names how many such reads were
  seen in how many files, and the sites are listed with their reason

#### Scenario: The one-hop limit is stated even with nothing to follow

- **GIVEN** a repository whose every environment read names its variable with a literal
- **WHEN** `analyze_env_impact` runs
- **THEN** `boundaries` still states the one-hop limit and says no unfollowed read was found

### Requirement: EnvImpactNamesIacDeclarationSites

`analyze_env_impact` SHALL report, in `declaredBy`, each infrastructure site in the repository that
sets the variable — Kubernetes container `env`, compose `environment`, Dockerfile `ENV`, Terraform,
OpenTofu, or CloudFormation function environment maps, ECS container definitions, GitHub Actions
`env` — with ecosystem, resource, file, line, and whether a literal value is present. No value SHALL
appear in any output. A source whose keys cannot be listed (`envFrom`, `env_file`, an expression)
SHALL be listed as an opaque source, and a variable no file sets SHALL be `undeclared-in-corpus`,
with the boundary that runtime injection and external secret stores are not visible.

#### Scenario: Manifests that set a variable are named

- **GIVEN** `DATABASE_URL` read in `src/db.ts`, set in a Kubernetes Deployment and in
  `docker-compose.yml`
- **WHEN** `analyze_env_impact` runs for `DATABASE_URL`
- **THEN** `declaredBy` lists both sites with file and line, and no output contains either value

#### Scenario: A variable no file sets

- **GIVEN** a variable read in code and set by no file in the repository
- **WHEN** `analyze_env_impact` runs for it
- **THEN** it is `undeclared-in-corpus`, and the boundary says it may be set at runtime

### Requirement: BlastRadiusNamesManifestsStillSettingARemovedRead

`blast_radius` SHALL list, in `envDeclarations`, each env var a changed code file read at the base
and that no code file in the working tree reads, with the infrastructure sites that still set it. A
name still read in another file SHALL NOT be listed.

#### Scenario: A code rename shows the stale manifests

- **GIVEN** a diff that renames the read of `DATABASE_URL` to `DB_URL`, and two manifests that set
  `DATABASE_URL`
- **WHEN** `blast_radius` runs on the diff
- **THEN** `envDeclarations` lists `DATABASE_URL` with both manifest sites

### Requirement: PeerFootprintsAreSharedAcrossWorktrees

The system SHALL keep a board of live agent footprints in the clone's git common directory, so every
worktree of one clone reads the same entries with no network service. `declare_footprint` SHALL
record an entry (actor, worktree, branch, write-set and read-set resolved to symbols with their
content hashes, a title of at most 120 characters) and SHALL return the hazards between it and every
live peer entry, using the existing footprint and hazard classifier plus a `duplicate-intent` class
for two write-sets that create the same symbol name or file. `map_in_flight_conflicts` SHALL treat
live entries as agent task descriptors, and `fleet_status` SHALL list them. An entry SHALL end when
released, when its branch is merged or deleted, or when it is not refreshed within the session
expiry rule. A check git could not answer SHALL NOT end an entry: when the clone's branches cannot
be listed, neither a deleted nor a merged branch is detected, and the entry ends on release or on the
expiry rule. A branch whose short name git disambiguates (`heads/<name>`, when a tag shares the name)
SHALL be matched to its branch, not read as deleted. Entry titles SHALL be redacted and withheld when instruction-shaped, and every peer field
SHALL be served as `local-unreviewed` data. Hazards SHALL be advisory unless `enforcement.policy`
names them blocking.

#### Scenario: Sibling worktrees see each other

- **GIVEN** two worktrees of one clone, where the agent in the first declares a write-set containing
  `parseConfig`
- **WHEN** the agent in the second declares a write-set containing `parseConfig`
- **THEN** the response reports a write-write hazard naming the first agent's worktree and branch

#### Scenario: Two agents about to write the same new function

- **GIVEN** a live entry whose write-set creates `normalizeUrl` in `src/url.ts`
- **WHEN** another agent declares a write-set creating `normalizeUrl` anywhere in the repository
- **THEN** a `duplicate-intent` hazard names both entries

#### Scenario: A landed branch leaves the board

- **GIVEN** a live entry for branch `feat-a`
- **WHEN** `feat-a` is merged and any agent reads the board
- **THEN** the entry is no longer live

### Requirement: ClaimKindsCoverContractsAndDecisions

`verify_claim` SHALL accept the kinds `endpoint-implemented` and `endpoint-consumed` (subject: an
OpenAPI or Swagger operation address) and `decision-governed` (subject: a symbol), and SHALL return
the existing verdicts and receipt shape for each. A refuted `endpoint-consumed` verdict SHALL be
scoped to the indexed repository and SHALL name external callers as not visible.
`decision-governed` SHALL apply recall's freshness rules, so an orphaned memory is never counted as
governing. A subject the evaluator cannot assess SHALL yield `unverifiable` with the reason.

#### Scenario: An unimplemented operation is refuted

- **GIVEN** a spec declaring `DELETE /v1/orders/{id}` and no handler serving it
- **WHEN** `verify_claim` runs with kind `endpoint-implemented` on that address
- **THEN** the verdict is refuted and names the spec file and line

#### Scenario: No indexed caller is not "no caller"

- **GIVEN** an operation `POST /v1/webhooks/stripe` with no consumer in the indexed repository
- **WHEN** `verify_claim` runs with kind `endpoint-consumed`
- **THEN** the verdict is refuted, scoped to the indexed repository, and states that external callers
  are not visible

#### Scenario: Removing a governed symbol names the decision

- **GIVEN** an authoritative decision anchored to `DeprecatedHandler`
- **WHEN** `verify_claim` runs with kind `decision-governed` on `DeprecatedHandler`
- **THEN** the verdict is confirmed and the receipt names the decision id and its freshness

### Requirement: EditsAfterTheLastTestRunAreNamed

When the harness payloads delivered to OpenLore's after-tools hook (which receives every tool
call, not only edits) include a shell command that
matches a test command the repository declares (a package test script, a CI run step, a test build
target) or a runner from a closed list, the session ledger SHALL record the time of the run, its exit
status when the payload carries one, and the content hashes of the session's edited symbols at that
moment. The before-stop receipt SHALL name the symbols edited after the most recent recorded run and
the tests that reach them. The system SHALL NOT run any test. When no hook payloads were received,
the fact SHALL be withheld and the reason stated.

#### Scenario: An edit after the test run is named

- **GIVEN** a session that edits `parseConfig`, runs `npm test`, then edits `loadDefaults`
- **WHEN** the before-stop hook runs
- **THEN** the receipt names `loadDefaults` and the tests that reach it, and does not name
  `parseConfig`

#### Scenario: No payloads means no claim

- **GIVEN** a harness that delivers no after-tools payloads
- **WHEN** the before-stop receipt is built
- **THEN** it states that test runs are not observed, rather than naming every edited symbol

### Requirement: LeaseTokensAreReturnedWithServedContext

`orient` and `recall` SHALL return a `leaseToken` that identifies the set of (symbol or file, content
hash) pairs they served and that any process on the same clone can resolve for a bounded time. A
response that served nothing SHALL carry no token.

#### Scenario: A sub-agent checks its parent's lease

- **GIVEN** a `leaseToken` returned to a parent agent by `orient`, and a later edit to one of the
  served symbols
- **WHEN** a sub-agent in another process asks `verify_claim` whether that lease is current
- **THEN** the verdict is refuted and names the changed symbol

### Requirement: LeaseTokensAreVerifiableClaims

`verify_claim` SHALL accept the kind `lease-current` with a `leaseToken` as the subject, and SHALL
return `confirmed` when every (address, hash) in the token still matches, `refuted` listing each
entry that changed, and `unverifiable` when the token is unknown or expired.

#### Scenario: A changed served symbol refutes the lease

- **GIVEN** a `leaseToken` from an `orient` call that served `parseConfig`, and a later edit to it
- **WHEN** `verify_claim` runs with kind `lease-current` on the token
- **THEN** the verdict is refuted and names `parseConfig`

### Requirement: DeployedHandlersAreLiveAndDisclosed

`find_dead_code` SHALL treat a function bound by a `deploys_symbol` edge as an entry point
(`rootKinds.deployed`), and SHALL list the function resources whose handler binds to no indexed
function in `unresolvedDeployBindings` with the reason.

#### Scenario: A deployed handler is not dead code

- **GIVEN** a Terraform `aws_lambda_function` with `handler = "src/orders.handler"` and no in-code
  caller of `handler`
- **WHEN** `find_dead_code` runs
- **THEN** `handler` is not a dead-code candidate, and `rootKinds.deployed` counts it

### Requirement: ContractRootsAreCountedByProtocol

`find_dead_code` SHALL label a root kept live by an `implements_endpoint` edge by the protocol of
the contract element it serves, read from that element's own format tag: `rootKinds.grpcHandlers`
for a protobuf RPC, `rootKinds.graphqlResolvers` for a GraphQL field, and `rootKinds.httpHandlers`
for an HTTP route. The three counts SHALL be disjoint, with `rootKinds.deployed` taking precedence
over all of them. `httpHandlers` SHALL remain the fallback lane: a binding whose contract node
carries no readable format tag is counted there. `rootKinds` as a whole is not a partition — a root
in a config-wired file is counted under `externallyWired` as well as under every other kind it
matches — and this requirement does not make it one.

#### Scenario: A gRPC method is not counted as an HTTP handler

- **GIVEN** a Go method bound to a protobuf RPC by an `implements_endpoint` edge
- **WHEN** `find_dead_code` runs
- **THEN** `rootKinds.grpcHandlers` counts it and `rootKinds.httpHandlers` does not

#### Scenario: A GraphQL resolver is not counted as an HTTP handler

- **GIVEN** a resolver bound to a GraphQL field by an `implements_endpoint` edge
- **WHEN** `find_dead_code` runs
- **THEN** `rootKinds.graphqlResolvers` counts it and `rootKinds.httpHandlers` does not

### Requirement: FrameworkRouteHandlersAreLiveFromTheRouteInventory
`get_route_inventory` and `find_dead_code` read the same build and SHALL NOT contradict each
other. `find_dead_code` SHALL join the `route-inventory.json` written by `analyze` into its
liveness roots, resolving each inventoried route to a graph node by file and handler name, and
SHALL count the resolved roots in `rootKinds.httpHandlers` with a `routeInventoryRoots` receipt.
A handler SHALL be rooted ONLY when it resolves to exactly one declaration in that file: a
handler resolving to several declarations, to none, in a file not in the index, with no name, or
past the join's route cap SHALL NOT be rooted, SHALL be counted by reason in
`routeRootsNotAssessed`, and SHALL never be guessed — a root attributed to the wrong declaration
would make real dead code look live. A candidate the inventory names as a handler SHALL NOT carry
the reason "not a route handler" and SHALL NOT be rated `high`. An absent, oversized, truncated,
or non-JSON inventory SHALL degrade to the edge-derived roots WITH a stated boundary, never
crash and never read as "no routes".
#### Scenario: A decorator route with no declared contract is not dead
- **GIVEN** a `@Controller()` class whose `@Get('broadcast')` method has no in-repo caller and no
  declared OpenAPI operation (`contractSource: "none"`)
- **THEN** the method is not a dead-code candidate and `rootKinds.httpHandlers` counts it
#### Scenario: A Next.js App Router route handler is not dead
- **GIVEN** `export async function POST` in `app/api/graphql/route.ts` with no in-repo caller
- **THEN** `POST` is not a dead-code candidate
#### Scenario: A handler that cannot be pinned is disclosed, not guessed
- **GIVEN** an inventoried route whose handler name matches two declarations in its file
- **THEN** neither declaration is rooted, both are capped at `low` with the inventory named as the
  reason, and `routeRootsNotAssessed` counts the route under `ambiguous`
#### Scenario: A corrupt inventory degrades with a disclosure
- **GIVEN** a `route-inventory.json` that is absent or truncated mid-JSON
- **THEN** the answer is the edge-derived one it had before the join, and
  `routeInventoryRoots.boundary` states that the inventory could not be read

### Requirement: AmbientDeclarationsAreNotDeadCodeCandidates
A function-shaped symbol in a TypeScript ambient declaration file (`.d.ts`, `.d.mts`, `.d.cts`)
is a bodyless type declaration: there is no code in it to be dead. `find_dead_code` and every
conclusion built on its dead set (`report_coverage_gaps`, `get_landmarks`, `verify_claim`) SHALL
NOT report such a symbol as a dead-code candidate at any confidence, and SHALL count the
exclusion in `declarationsExcluded` rather than drop it silently.
#### Scenario: A declared static method is not dead code
- **GIVEN** `public static create(properties?: ITrace): Trace;` in a `.d.ts` file, with no caller
- **THEN** `create` is absent from `candidateDead` and `declarationsExcluded.count` includes it

### Requirement: GeneratedFileSymbolsAreNeverHighConfidenceDead
A generated file's symbols are driven by whatever generated them — protobuf reflection, Go struct
embedding, a runtime registry — not by a direct in-repo call. `find_dead_code` SHALL classify each
candidate's file through the generated-file guard and SHALL cap a candidate in a generated,
vendored, or lockfile-classified file at `low`, naming the guard's rule, what matched, and its
certainty in the reason. Such symbols MAY remain candidates (nothing proves a caller), but SHALL
NOT be asserted `high`. A guard rule that could not run SHALL be disclosed as a caveat.
#### Scenario: Protobuf plumbing is not asserted dead
- **GIVEN** a `*.pb.go` file whose header reads `Code generated by protoc-gen-go. DO NOT EDIT.`
  and whose `ProtoReflect` method has no in-repo caller
- **THEN** `ProtoReflect` is rated `low`, and the reason names the `header-marker` rule

### Requirement: PeersAreToldWhenASymbolTheyReadChanges

When a live peer on the footprint board changes a symbol in the read-set this worktree's agent
declared (`declare_footprint`), the next `after-tools` receipt SHALL name the symbol, its file, the
peer's actor, branch, and worktree, and when the read-set was declared, as a neutral fact, once per
session. The change SHALL be computed from the board and the peer's working tree, with no message
transport: the declared text no longer holds in the peer's tree (a deleted file counts), and the peer's base
commit at declaration and its base now both still hold it, so a peer that branched from an older
version or rebased onto another change is not blamed. An
edit to a symbol outside the declared read-set SHALL produce no notice.

#### Scenario: A peer changes what I read

- **GIVEN** an agent that declared reading `parseConfig`, and a peer in another worktree that then
  changes `parseConfig`'s body
- **WHEN** the agent's next after-tools hook runs
- **THEN** the receipt names `parseConfig`, its file, the peer's actor, branch, and worktree, and
  the declaration time

#### Scenario: Unrelated peer work is quiet

- **GIVEN** a peer that edits only symbols this agent did not declare reading
- **WHEN** the agent's next after-tools hook runs
- **THEN** no peer notice is printed

#### Scenario: An older base is not a change

- **GIVEN** a peer whose base commit predates this agent's version of a declared symbol, and who has
  not edited it
- **WHEN** the agent's next after-tools hook runs
- **THEN** no peer notice is printed

### Requirement: PeersAreToldWhenAServedSymbolChanges

When a live peer on the footprint board changes a function that `orient` or `recall` served under
the hook's analysis root (in any session) within the board's live window, the next `after-tools`
receipt SHALL name the function, the peer, and when it was served, once per session per peer and
symbol, with the same attribution rule as a declared read: the peer's bases at declaration and now
still hold the served text. A symbol both declared and served SHALL be named once, as declared.

#### Scenario: A peer changes what I was served

- **GIVEN** a worktree where `orient` served `parseConfig`, and a peer that then changes its body
- **WHEN** the next after-tools hook runs in that worktree
- **THEN** the receipt names `parseConfig`, the peer, and the time it was served

#### Scenario: An old serve is quiet

- **GIVEN** a function served longer ago than a board entry lives without a refresh
- **WHEN** a peer changes it
- **THEN** no peer notice is printed

### Requirement: FleetRecordsAndPlansUseTheBoard

Fleet verification records SHALL live next to the peer board in the git common directory so every
worktree of the clone reads them; a legacy per-worktree record SHALL still be read, and is folded
into the shared file on the next write. Records are written by any worktree: only well-formed ones
are read, their text is screened before it is served, a file that cannot be read is never written
over, and a record from another worktree is listed as `other-worktree`, not checked against this
worktree's code. `plan_parallel_work` SHALL offer an option that adds live board entries from other
worktrees to the planned tasks, named `board:<actorId>`; this directory's own entries are not added.

A verification record SHALL end on the same evidence as a peer-board entry, decided by the board's
own predicates rather than a copy of them: not re-proven within 30 minutes (the session expiry
rule), its recorded directory removed, its branch deleted, or its branch merged into the default
branch. A record SHOULD carry the time it was recorded. That field is optional, so a record written
before this rule existed still parses.

A rule the record does not carry the evidence for SHALL be reported as unknown and skipped, never
resolved as ended. A record with no recorded time, or one whose recorded time cannot be read as a
date, SHALL NOT be expired. A record with no recorded directory SHALL NOT be a removed worktree. A
base commit that is not a commit id SHALL leave the merged rule unknown instead of being passed to
git. A git command that could not be answered SHALL NOT be read as evidence: when the clone's
branches cannot be listed at all, the branch rules SHALL be unknown rather than `branch-deleted`. A
branch absent from the clone SHALL be `branch-deleted` only when the record carries evidence that
the name was a local branch when it was written, captured at write time; without it the branch rules
SHALL be unknown, since the same field may name a task that never was a branch. Judging many records
SHALL cost the same git work as judging one record per distinct branch.

`fleet_status` SHALL stay read-only, reporting ended records as a count with their reasons and never
as a live verdict, and SHALL name the rules it could not evaluate; the next write SHALL remove ended
records from the records file. The surface SHALL disclose that nothing re-proves a record, so a
verdict decays 30 minutes after it was recorded, and that no tool records a verdict yet, so an empty
record list means nothing was recorded rather than that nothing holds.

#### Scenario: A verdict whose branch landed is no longer live

- **GIVEN** a verification record proved on a branch that is then merged into the default branch
- **WHEN** fleet status is read
- **THEN** the record is reported as ended with the reason `branch-merged`, not as a live verdict

#### Scenario: A record with no recorded time is not expired

- **GIVEN** a verification record carrying no recorded time
- **WHEN** fleet status is read long after the session expiry
- **THEN** the record is still live, and the expiry predicate is disclosed as unknown for it

#### Scenario: Git that cannot be asked is not evidence of a deletion

- **GIVEN** a verification record in a directory that is not a git work tree
- **WHEN** fleet status is read
- **THEN** the record is still live, the branch predicates are disclosed as unknown, and the next write does not remove it

#### Scenario: A name that was never a branch is not a deleted branch

- **GIVEN** a verification record whose branch names a task that is not a branch of this clone
- **WHEN** fleet status is read
- **THEN** the record is still live and the branch predicates are disclosed as unknown

#### Scenario: A base commit that is not a commit id is never passed to git

- **GIVEN** a verification record whose base commit is not a hexadecimal commit id
- **WHEN** its lifecycle is judged
- **THEN** the merged predicate is unknown, no revision is passed to git, and the record stays live

#### Scenario: An ended record is removed on the next write

- **GIVEN** a verification record that has ended
- **WHEN** the next verification verdict is recorded
- **THEN** the ended record is no longer in the records file

#### Scenario: A fleet verdict is shared

- **GIVEN** a fleet verification record proved in worktree A
- **WHEN** worktree B reads fleet status
- **THEN** the record is visible

#### Scenario: Board entries join a plan

- **GIVEN** a live board entry for agent B, and the board option set
- **WHEN** agent A calls `plan_parallel_work` with its own task
- **THEN** the plan includes agent B's entry as a task

### Requirement: ContractOperationsSurfaceInTheBriefings

`orient` SHALL include, as an additive `contracts` field, the OpenAPI operations served by indexed
routes in the files of its relevant functions or in route files that name one of them, and
`blast_radius` SHALL include the same for routes in the files the diff changes. Each entry SHALL
name the operation address, `operationId`, specification file and line, serving route, required
parameters and body properties, and deprecation. A route SHALL match by method and full path, or
without the base path only when unique and not all-parameter; nothing is added otherwise.

#### Scenario: orient shows the contract of the handler being edited

- **GIVEN** a task whose relevant functions are in `src/orders.ts`, which has an indexed
  `POST /orders` route, and an OpenAPI document declaring `POST /v1/orders` with required body
  properties `sku` and `qty`
- **WHEN** `orient` returns
- **THEN** `contracts` names `POST /v1/orders`, the spec file and line, and `sku` and `qty`

#### Scenario: No handler in scope

- **GIVEN** a task whose files have no indexed route
- **WHEN** `orient` returns
- **THEN** there is no `contracts` field and no specification is read

### Requirement: ChangedSpecificationsSurfaceTheirBoundCode

`blast_radius` SHALL include, as an additive `changedContracts` field, the contract elements
declared by the specification files the diff changes, and for each element the indexed route
handler that serves it and the in-repo client call sites that consume it. Consumers SHALL be read
from the whole repository, not from the diff, because a specification change affects callers the
diff does not touch. The field SHALL be a blast radius and never a verdict: it SHALL NOT compare
against a base revision or grade the change, and its note SHALL name
`certify_service_contract` as the tool that does.

An element SHALL be reported `unbound` only when nothing prevented a binding from being seen: a
concrete-method route is indexed, no route matched it ambiguously, the consumer scan ran and was
not capped, and its path is not all-parameter. Each of those conditions SHALL instead be
disclosed as not assessed. A call site SHALL be counted as a consumer only when its literal URL
has no host or a host the specification's `servers` declares; a specification declaring no host,
and the languages the consumer scan reads, SHALL be disclosed. Where several indexed routes match
one operation, no single handler SHALL be named and the candidates SHALL be disclosed. A changed
specification that cannot be parsed, cannot be read, was never examined under the scan cap, or
parses with no recognized operation SHALL be named rather than omitted. Elements and consumers
SHALL be bounded with exact omitted counts.

#### Scenario: A specification-only diff still briefs

- **GIVEN** a diff that edits `api/openapi.yaml` and no source file, an indexed `POST /orders`
  route in `src/orders.ts`, and a client in `src/client.ts` calling `GET /v1/orders/{id}`
- **WHEN** `blast_radius` returns
- **THEN** `changedContracts` names `POST /v1/orders` with its serving route, and
  `GET /v1/orders/{id}` with the consuming call site, though neither source file is in the diff

#### Scenario: No route index is not an unbound operation

- **GIVEN** a changed specification in a repository with no route inventory
- **WHEN** `blast_radius` returns
- **THEN** no element is marked `unbound`, and `notAssessed` says the serving handler was not
  assessed

#### Scenario: A wildcard-method route may still serve the operation

- **GIVEN** a changed specification and a repository whose only indexed route carries a wildcard
  method, as Django routes do
- **WHEN** `blast_radius` returns
- **THEN** no element is marked `unbound`, and `notAssessed` names the wildcard-method routes

#### Scenario: A call to another host is not a consumer

- **GIVEN** a specification declaring `servers: https://api.example.com/v1` and an operation
  `GET /alpha`, and a repository whose only matching call is to
  `https://totally-unrelated.example.net/v1/alpha`
- **WHEN** `blast_radius` returns
- **THEN** the element has no `consumedBy`, and `notAssessed` says call sites targeting another
  host were not counted

#### Scenario: Two handlers match, so neither is named

- **GIVEN** a changed specification whose operation is matched by indexed routes in two files
- **WHEN** `blast_radius` returns
- **THEN** the element has no `servedBy` and is not `unbound`, and `notAssessed` names both
  candidate files

#### Scenario: The diff touches no specification

- **GIVEN** a diff that changes only source files
- **WHEN** `blast_radius` returns
- **THEN** there is no `changedContracts` field

### Requirement: LiteralPayloadsAreCheckedAgainstRequiredProperties

For each in-repo client call site of an operation whose request body requires properties,
`certify_service_contract` SHALL report each required property a literal body (an object, or
`JSON.stringify` of one) lacks, and a call with no body, as an advisory
`contract-payload-missing-required` finding naming the call site and the operation. A body that is
not a literal SHALL be listed as not assessed, never reported as conforming.

#### Scenario: A missing required field is named

- **GIVEN** an operation `POST /orders` whose request body requires `customerId` and `items`, and a
  call site sending `JSON.stringify({ items })`
- **WHEN** `certify_service_contract` runs
- **THEN** a `contract-payload-missing-required` finding names the call site and `customerId`

#### Scenario: A built payload is not called conforming

- **GIVEN** a call site whose body is a variable built elsewhere
- **WHEN** the check runs
- **THEN** the call site is listed as not assessed

### Requirement: SessionCountsAreExposedAsData

`openlore status --json` SHALL report, for the elements the agent's edits changed (as the after-edit
hook attributes them; withheld without that report), counts of body-only changes, signature changes,
unclassified changes (signature unreadable or possibly cut), symbols first seen after the agent
edited them, declared contract elements changed, and declared infrastructure resources changed (each
element in exactly one), and of changed exported symbols. A declaration has no declaration line to
compare, so it SHALL be counted on its own line rather than as an unclassified symbol. It SHALL NOT
compute a percentage, score, or threshold.

#### Scenario: Counts, not budgets

- **GIVEN** a session that changed the bodies of two functions and the signature of a third,
  and two of the three are exported
- **WHEN** `openlore status --json` runs
- **THEN** it reports body-only 2, signature-changed 1, exports-changed 2, and no percentage or
  threshold field

#### Scenario: A declared operation is counted as what it is

- **GIVEN** a session in which the agent changed one declared OpenAPI operation
- **WHEN** `openlore status --json` runs
- **THEN** it reports one contract element changed and no unclassified change

### Requirement: VerifyChangeCarriesPayloadFindings

`verify_change` SHALL carry `contract-payload-missing-required` findings for call sites on lines the
diff adds or changes, and in files not yet added to git, as receipt items and as findings
`enforcement.policy` classifies; an older call site in a touched file SHALL NOT be reported. It SHALL
state how many request bodies there it could not read.

#### Scenario: A new call site without a required field

- **GIVEN** a diff that adds `fetch('/orders', { method: 'POST', body: JSON.stringify({ items }) })`
  for an operation requiring `customerId`
- **WHEN** `verify_change` runs
- **THEN** its receipt names the missing `customerId`

### Requirement: ContractConsumersNameTheirTests

With a base ref, each in-repo consumer of a `breaking` or `dangerous` element reported by
`certify_service_contract` SHALL carry the tests that reach the indexed function holding the call,
or the reason they were not computed; it SHALL never be shown as having no tests when they were not
computed.

#### Scenario: A breaking change names the tests to run

- **GIVEN** a removed operation `DELETE /v1/orders/{id}` called from `drop` in `src/client.ts`, and a
  test that calls `drop`
- **WHEN** `certify_service_contract` runs with a base ref
- **THEN** the call site carries that test

#### Scenario: Without an index

- **GIVEN** no analysis index
- **WHEN** the same check runs
- **THEN** each consumer says its tests were not computed and why

### Requirement: ServedContractsAndResourcesCarryCanonicalHashes

Contract elements and IaC resources SHALL be tracked in the ledger like code symbols, with a hash
computed as SHA-256 over the element's parsed fields serialized with sorted keys, so that a
formatting-only change does not change the hash and a changed field, path, or attribute does. The
background-change note SHALL name such an element by its address and file.

#### Scenario: A teammate edits the spec the agent read

- **GIVEN** a session that was served the operation `POST /v1/checkout` from `openapi.yaml`, and a
  second process that then adds a required property to its request body
- **WHEN** the agent makes its next tool call
- **THEN** the note names `POST /v1/checkout` and `openapi.yaml`

#### Scenario: Re-indenting the spec is not a change

- **GIVEN** the same session, and a second process that only re-indents `openapi.yaml`
- **WHEN** the agent makes its next tool call
- **THEN** no note names the operation

### Requirement: OrientShowsTheInfrastructureAHandlerDependsOn

`orient` SHALL list, as one budgeted additive field, each resource bound to a function in its scope
by a `deploys_symbol` edge and, for those deployed functions, the environment variables they read
with the infrastructure sites that set them. A variable no site the scan read sets SHALL be named
as undeclared rather than omitted, and whatever the scan or the read pass could not cover SHALL be
disclosed beside it, so `undeclared` is never an absolute claim. Nothing SHALL be read for the
field when no resource runs a function in scope, so a task that touches no deployed handler pays
only one pass over the edge list.

#### Scenario: orient on a Lambda handler names its resource and manifests

- **GIVEN** a Lambda resource whose handler binds to `handler` in `src/orders.ts`, which reads
  `TABLE_NAME`, set in the same Terraform resource
- **WHEN** `orient` runs on a task about `handler`
- **THEN** the briefing names `aws_lambda_function.orders` and the Terraform site that sets
  `TABLE_NAME`

#### Scenario: A variable the repository does not set

- **GIVEN** the same handler, which also reads `AWS_REGION`, which no indexed manifest sets
- **WHEN** `orient` runs
- **THEN** `AWS_REGION` is named as undeclared

#### Scenario: A task that touches no deployed handler

- **GIVEN** a scope whose functions read environment variables and that no resource deploys
- **WHEN** `orient` runs
- **THEN** the field is absent, and neither the scope's files nor the infrastructure manifests are
  read for it

### Requirement: UnboundContractHandlerIsNeverHighConfidenceDead

A handler bound to a declared operation is a liveness root, so a binding the contract projection
REFUSED to make roots nothing: a gRPC server registration or a GraphQL resolver map can name a
function literally while that function still reaches no root. `find_dead_code` SHALL NOT report
such a symbol in its highest-confidence dead tier, and SHALL disclose the reason. This governs
bindings the projection REFUSED; a handler whose registration style was never read at all — its RPC
stays in `unboundRpcs` — is outside it and may still be rated `high`.

A candidate SHALL be capped at `low` when its name matches a symbol a refused registration or
resolver entry WROTE, or when its class matches the implementation class a refused registration
named — narrowed to the one directory where the projection's own scope rule proves the class can
live nowhere else, and matched by name alone where no such proof exists. A refusal that names NO
function, and whose implementation argument could not be read, SHALL cap every candidate in the file
that declares the registration: the handler names are not in the registration, and such an object is
written where it is registered. A refusal that names no function and whose implementation WAS
readable — an inline handler, or an unknown field or service with an all-inline map — SHALL cap
nothing, because it left no named symbol unrooted and a cap would state a reason that is false. Each
cap SHALL carry a reason naming the refused contract wiring and pointing at
`contractRootsNotAssessed`, and SHALL NOT assert identity where the match is by name alone.

The cap SHALL read the COMPLETE refusal list. Because each disclosure's `items` are bounded for a
reader, the producer SHALL carry the deduplicated symbol, class and file names over every refusal;
a reader's cap SHALL NOT decide whether a handler can be called confidently dead. An index that
cannot name every refusal — one written before those names were carried, or one past the name
list's own disclosed cap — SHALL have NO candidate rated high-confidence dead, and SHALL state how
many refusals it cannot name at report level and in its soundness caveats, not only on a candidate
that reached the highest tier.

The cap only ever LOWERS a verdict — it never promotes a candidate, and it never removes one from
the candidate set, which stays the reachability partition `deadCodeIds` and `find_dead_code` share.

The cap is a LOWER BOUND and the response SHALL say so. NOT covered: an implementation object
assembled in a module other than the registration's; a registration style the scan does not read at
all, whose RPC is listed in `unboundRpcs`; GraphQL resolver-plumbing keys, which produce no refusal;
and OpenAPI `unresolvedBindings`, which name no symbol (the one name a route carries substitutes a
placeholder when extraction fails, so it cannot ground a symbol match). Where a refusal names only a
file, unrelated candidates in that file are capped as well: precision is lost, soundness is not.

#### Scenario: A method whose class a refused gRPC registration named

- **GIVEN** a Go method `orderServer.GetOrder` that reaches no liveness root, and an unresolved
  registration naming `orderServer` as its implementation class
- **WHEN** `find_dead_code` runs with a dependency-graph signal that does not import the method by
  name
- **THEN** the candidate is rated `low`, not `high`, and its reason names the refused registration

#### Scenario: A registration whose implementation argument could not be read

- **GIVEN** `server.addService(Echo.service, serviceImplementation)` in `examples/cancellation/server.js`,
  disclosed as a `not-literal` refusal naming no symbol, and a candidate-dead handler declared in
  that file
- **WHEN** `find_dead_code` runs
- **THEN** the candidate is rated `low` and its reason names the unreadable implementation argument

#### Scenario: A readable refusal that names no function caps nothing

- **GIVEN** a refusal in a file holding an unrelated candidate whose reason is
  `inline-implementation`, `unknown-field` or `unknown-service` with an all-inline map, and no other
  refusal naming that file
- **WHEN** `find_dead_code` runs
- **THEN** the candidate keeps its `high` rating

#### Scenario: A resolver a refused GraphQL resolver map named

- **GIVEN** an unresolved resolver entry naming the function `order`, and a candidate-dead function
  of that name
- **WHEN** `find_dead_code` runs
- **THEN** the candidate is rated `low` and its reason names the refused resolver map

#### Scenario: More refusals than the reader slice lists, all named by the index

- **GIVEN** 43 unresolved registrations of which the disclosure lists 20, and complete name lists
  naming all 43
- **WHEN** `find_dead_code` runs
- **THEN** a candidate no refusal names keeps its `high` rating — the reader slice decides nothing

#### Scenario: An index that cannot name every refusal

- **GIVEN** an index whose refusal names are incomplete (written before they were carried, or past
  the name cap)
- **WHEN** `find_dead_code` runs
- **THEN** no candidate is rated `high`, and the count of unnamed refusals appears in
  `contractRootsNotAssessed` and in `soundness.caveats`, whatever each candidate's tier

#### Scenario: A class cap is scoped where the projection proves it

- **GIVEN** a Go registration naming the unqualified type `server` in `greeter/`, and an unrelated
  struct of the same name in `metrics/`
- **WHEN** `find_dead_code` runs
- **THEN** the method in `greeter/` is capped and the one in `metrics/` is not

#### Scenario: A candidate no contract wiring names is unaffected

- **GIVEN** an unresolved registration naming neither the candidate's name nor its class, and no
  truncation
- **WHEN** `find_dead_code` runs
- **THEN** the candidate keeps its `high` rating and carries no contract reason

### Requirement: SemanticChangeProvenanceIsReproducibleAndPortable

The system SHALL provide an opt-in `certify_provenance` conclusion tool that emits a semantic change
certificate for the working tree against a base resolved through `resolveBaseRefDisclosed`. The
certificate SHALL record what the change does: the structural delta as counts, the blast radius, the
specs touched and any drift, and the tests reaching the change. The certificate SHALL be
reproducible (same inputs produce a byte-identical document) and content-addressed by a digest of
its predicate body, so that any consumer can recompute it and verify it rather than trusting its
source. It SHALL be emittable as an in-toto statement with a stable, versioned `predicateType`
(input `format: "in-toto"`), and equivalently as standalone JSON; OpenLore SHALL emit the document
and SHALL NOT perform signing. The certificate SHALL disclose unresolved dynamic dispatch and
present its claims as a sound lower bound, never as "safe"; a base that cannot be resolved SHALL be
an error unless the caller opts in to a disclosed fallback. It SHALL cross-reference
`change_impact_certificate` as its sibling — that tool briefs the author's pending diff in-session,
this emits a portable, recomputable record a third party can verify.

#### Scenario: A consumer recomputes and verifies the certificate

- **GIVEN** a certificate emitted for a working tree and base, and its recorded digest
- **WHEN** a consumer calls `certify_provenance` over the same tree and base
- **THEN** the document is byte-identical and the digest matches, so the certificate is verified
  without trusting who produced it

#### Scenario: It attaches to existing attestation without replacing it

- **WHEN** the certificate is requested with `format: "in-toto"`
- **THEN** it is a statement with a stable versioned `predicateType`, and OpenLore performs no
  signing of its own

#### Scenario: A bad base is an error

- **GIVEN** a base ref that cannot be resolved and no opt-in fallback
- **WHEN** the certificate is requested
- **THEN** the tool returns an error with the reason rather than certifying against a substituted
  base

### Requirement: MergeSemanticCompatibilityIsCertified

The system SHALL provide an opt-in `certify_merge` conclusion tool that, given two refs and their
merge-base, deterministically certifies their structural compatibility: each symbol one side
removed or changed in signature is joined — in both directions — against the direct call edges the
other side added into it; only direct call edges are joined. Each finding SHALL be classified
`incompatible` (severity `error`) or `potentially-incompatible` (severity `warning`) using the same
closed classification rules as public-surface certification — a change that cannot be proven
compatible is `potentially-incompatible`, never silently compatible — and SHALL name the edge and
the rule; the certificate's overall `verdict` and `summary` carry the labels, and the certificate
SHALL name the two refs and the base. The verdict SHALL be presented as a sound lower bound (`no-detected-conflict`, never
"safe"), and the certificate SHALL disclose that calls the other side already had, import edges,
unindexed languages, and dynamic dispatch are not assessed. A ref that cannot be resolved SHALL be
an error, not a certificate. Findings SHALL be emitted under the registered governance finding code
`merge-semantic-conflict`, advisory by default. The tool SHALL cross-reference its siblings:
footprint hazards (in-flight overlap) and the textual merge oracle (will git conflict) versus this
tool (what breaks when git does not).

#### Scenario: Cleanly merging branches are caught disagreeing

- **GIVEN** branch A adds a call to `parseConfig` and branch B adds a required parameter to
  `parseConfig`, with no textual overlap between the branches
- **WHEN** `certify_merge` runs on A and B
- **THEN** the certificate reports the A-call-site × B-signature-change join as `incompatible`
  with the classification rule

#### Scenario: A migrated rename is not a false conflict

- **GIVEN** branch B renames a symbol and updates every caller within B, and branch A adds a
  caller to the old name
- **WHEN** the certificate is computed
- **THEN** only A's new edge is reported, and B's migrated callers produce no finding

#### Scenario: The unprovable is never silently compatible

- **GIVEN** one branch changes a parameter type in a way that cannot be proven wider or narrower
  (an incomparable or untyped change, or a language with no signature classification), and the
  other branch adds a call to that function
- **WHEN** the certificate is computed
- **THEN** the finding is `potentially-incompatible`, with rule `signature-unprovable`

#### Scenario: An unresolvable ref is an error

- **GIVEN** a ref that cannot be resolved
- **WHEN** the certificate is requested
- **THEN** the tool returns an error and no certificate

### Requirement: FleetVerificationMemorySurvivesBaseDrift

The system SHALL hold, under the opt-in coordination preset, a verification memory of typed anchored
records, each carrying the base commit it was proven against and the symbols it was proven over.
When a live record is read in the worktree that recorded it, the system SHALL decide its state
deterministically with the freshness lease — `still-valid`, `invalidated` (an anchored symbol
changed), or `needs-reverification` (an anchor cannot be located, carries no content hash, or
cannot be checked) — and SHALL NOT serve a record as fresh without a graph to check it against. A
record from another worktree and an ended record are not classified here; see
`FleetRecordsAndPlansUseTheBoard`. The `fleet_status` conclusion SHALL report the classified records and the peer
board summary, and SHALL point to the dispatch, in-flight, and landing tools by name without running
them. Where records live, when they end, and the disclosure that no tool records a verdict yet are
stated in `FleetRecordsAndPlansUseTheBoard`.

#### Scenario: A still-valid record is reported without re-verification

- **GIVEN** a record proven against base commit X, read in the worktree that recorded it, and the
  base advances to Y touching unrelated code
- **WHEN** `fleet_status` is read before the record ends
- **THEN** the record is `still-valid`

#### Scenario: Drift invalidates the record

- **GIVEN** a live record, read in the worktree that recorded it, whose proven symbols a later
  commit changed
- **WHEN** `fleet_status` is read
- **THEN** the record is `invalidated`, not fresh

#### Scenario: A lost anchor is never silently trusted or dropped

- **GIVEN** a live record, read in the worktree that recorded it, whose anchored symbol can no
  longer be located
- **WHEN** `fleet_status` is read
- **THEN** the record is `needs-reverification`, surfaced as such, neither served fresh nor dropped

### Requirement: VerifyClaimSupportsTheTestedKind

`verify_claim` SHALL support a `tested` claim kind whose subject is a symbol. The verdict SHALL be
`confirmed` only when an `asserts-on` relationship exists, with the test file, test name, and
assertion line in the receipt. It SHALL be `refuted` only when a reachable symbol has no test
relationship of any class. It SHALL be `unverifiable` when the strongest class is `exercises` or
`reaches`, or when the framework's assertions were not recognized, and SHALL name which.

#### Scenario: An assertion-backed symbol is confirmed

- **WHEN** a `tested` claim is verified for a symbol whose output an assertion consumes
- **THEN** the verdict is `confirmed` and cites the test file, test name, and assertion line

#### Scenario: Reachability alone is not confirmed

- **WHEN** a `tested` claim is verified for a symbol its tests only reach
- **THEN** the verdict is `unverifiable` and names the class `reaches`

#### Scenario: An unrecognized framework is not refuted

- **WHEN** a `tested` claim is verified for a symbol whose tests use unrecognized assertions
- **THEN** the verdict is `unverifiable` and names the framework gap

### Requirement: ChangeAnswersCarryTestEvidence

`blast_radius` and `verify_change` SHALL report the evidence class of each test they list and the
strongest class for each changed symbol, without changing which tests are selected. `verify_change`
SHALL raise the advisory finding `changed-symbol-no-asserting-test` for a changed symbol whose
tests are in a recognized framework and none of which is `asserts-on`. The finding SHALL NOT be
raised when the framework is unrecognized.

#### Scenario: A changed symbol with only reaching tests

- **WHEN** `verify_change` runs on a diff that changes a symbol whose Vitest tests only reach it
- **THEN** the answer carries `changed-symbol-no-asserting-test` for that symbol as an advisory finding
- **AND** the tests to run are the same as before this change

#### Scenario: An unrecognized framework raises nothing

- **WHEN** the changed symbol's tests use a framework with no recognizer
- **THEN** no `changed-symbol-no-asserting-test` finding is raised and the gap is stated

### Requirement: LeaseDistinguishesStructuralMovement

The freshness lease SHALL tell repository movement that changed extracted structure apart from
movement that did not. When HEAD moved to a descendant of the orient commit, every file that
differs between the two is indexed at its HEAD bytes, and the structure fingerprint equals the one
taken at orient, the note SHALL say "repo moved; extracted structure unchanged" with the commit
checked, and the state SHALL NOT be lowered. Other movement SHALL behave as before.

#### Scenario: A comment-only commit does not degrade freshness

- **WHEN** a session has oriented and a commit of only comment and formatting edits follows
- **THEN** the freshness state stays as it was
- **AND** the note says the repository moved with extracted structure unchanged

#### Scenario: A structural commit still counts

- **WHEN** a session has oriented and a commit that changed one extracted fact follows
- **THEN** `repoMovedSinceOrient` is true and the state moves from `fresh` to `degraded` as before

### Requirement: StructureClaimIsRenewedOrDropped

While the structure-unchanged claim stands, the lease SHALL renew its proof whenever HEAD moves
again and on every check interval, and SHALL drop the claim when the proof fails or cannot be
run. A stale state SHALL NOT carry the claim.

#### Scenario: A later structural commit ends the claim at once

- **WHEN** the claim stands and a commit that changed an extracted fact follows
- **THEN** the next tool call drops the claim and the state moves from `fresh` to `degraded`

#### Scenario: An uncommitted edit after the proof ends the claim

- **WHEN** the claim stands and a changed file is edited structurally without a commit
- **THEN** the next check drops the claim

### Requirement: ChangeVerificationReceiptIsComposedAndActionable

The opt-in `verify_change` tool SHALL grade the working-tree diff against a base and return one
advisory receipt composed from existing checks: `blast_radius` (with tests to run and spec drift),
`structural_diff` (with check weakening), the generated-file guard, phantom references, and request
bodies. Each item SHALL name its subject, check, severity, and the fact behind it. Items SHALL be sorted by
severity and capped, with the omitted count stated.

#### Scenario: A change gets one ordered list

- **GIVEN** a diff that removes a called function, adds a call into a deprecated function, and
  touches code a requirement links to
- **WHEN** `verify_change` runs
- **THEN** the receipt lists the removed function first, the spec drift next, and the deprecated
  call last, each with its subject, check, severity, and the fact behind it, and it names the tests to run

#### Scenario: The receipt is capped, not a dump

- **GIVEN** a diff whose checks produce more items than the cap
- **WHEN** the receipt is built
- **THEN** it keeps the highest-severity items and states the number omitted

#### Scenario: A base that does not resolve is disclosed

- **GIVEN** a `baseRef` that git cannot resolve
- **WHEN** `verify_change` runs
- **THEN** the receipt is graded against the fallback base that `blast_radius` resolves, and a
  boundary names both the requested and the resolved base

#### Scenario: A failed check is a boundary, not a clean result

- **GIVEN** `structural_diff` fails for the diff
- **WHEN** `verify_change` runs
- **THEN** the receipt carries the other checks' items and a boundary that names the failure, and if
  `blast_radius` itself fails the tool returns an error instead of a receipt

#### Scenario: Policy classifies, the default is advisory

- **GIVEN** no `enforcement.policy` in the repository
- **WHEN** `verify_change` returns findings
- **THEN** `gated` is false and nothing blocks

#### Scenario: It grades, it does not author

- **WHEN** `verify_change` returns
- **THEN** it has run no tests and changed no file

### Requirement: VerificationReceiptCoversEveryDiffCheck

`verify_change` SHALL also report, each with proof: breaking exports with their consumers
(`certify_public_surface`), contract breaks and parity verdicts (`certify_service_contract`), env
keys the diff stops reading that an IaC site still sets, new architecture-rule violations,
`secret-added`, and `cycle-introduced`. Each `nextAction` SHALL state a fact, not an order, and the
receipt SHALL carry a `schemaVersion` field. A folded-in check that fails or passes its time limit
SHALL be a boundary and SHALL be named in `checksIncomplete`, never read as "no findings".

#### Scenario: Only a new violation is reported

- **GIVEN** the rule "core must not import cli", one violation at the base, and a diff that adds a
  second one
- **WHEN** `verify_change` runs
- **THEN** the receipt lists only the violation the diff added

#### Scenario: A pasted key is flagged without being repeated

- **GIVEN** a diff that adds a line with an API key that matches a credential pattern
- **WHEN** `verify_change` runs
- **THEN** a registered advisory `secret-added` finding names the file, line, and pattern class, and
  no output contains the key

#### Scenario: A narrowed export names its consumers

- **GIVEN** a diff that narrows a parameter type of an exported function another file calls
- **WHEN** `verify_change` runs
- **THEN** one item names the export, its rule code, and the consumer file, and it ranks above spec
  drift

#### Scenario: An env key still set is named with its line

- **GIVEN** a diff that stops reading an env var that a Dockerfile still sets
- **WHEN** `verify_change` runs
- **THEN** one item names the env var and the Dockerfile line

#### Scenario: Only a new import cycle is reported

- **GIVEN** a base where `a.ts` imports `b.ts`, and a diff that makes `b.ts` import `a.ts`
- **WHEN** `verify_change` runs
- **THEN** a registered advisory `cycle-introduced` finding names `a.ts` → `b.ts` → `a.ts`, and
  cycles present at the base are not reported

### Requirement: StagedDiffIsGradedOnlyWhenExact

`verify_change` SHALL accept an optional `staged` input. Because every composed check reads the
working tree, it SHALL grade the staged diff only when the working tree holds nothing beyond the
index, and SHALL otherwise fail naming the files that differ, returning no items.

#### Scenario: A staged-only change is graded

- **GIVEN** a change that is staged, and no unstaged or untracked file
- **WHEN** `verify_change` runs with `staged: true`
- **THEN** the receipt grades that change and is marked `staged: true`

#### Scenario: More than the index is refused

- **GIVEN** a staged change, plus an unstaged edit and an untracked file
- **WHEN** `verify_change` runs with `staged: true`
- **THEN** it fails naming both files, and returns no items

### Requirement: AbsenceVerdictsNeedASecondSource

An answer that a symbol is unused, unreachable or safe to change SHALL require zero unexplained
uses of its name in the working tree, as defined in the change design. `dead` SHALL also keep its
reachability rule. Otherwise the answer SHALL be `unverifiable`, with the exact count and up to
three `file:line` examples. A search that fails, is capped or runs without git SHALL also give
`unverifiable`.

#### Scenario: A call in a module array

- **GIVEN** a function called 40 times from a module-level array, with no call edge
- **WHEN** `verify_claim` checks `dead` or `safe-to-change`
- **THEN** the verdict is `unverifiable`, the count is 40, and three call lines are named

#### Scenario: A caller the graph does not hold

- **GIVEN** a Python function called only by a `_private` function that has no node
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names the call line

#### Scenario: A destructured dynamic import

- **GIVEN** the only use is `const { factCacheDisabledByEnv } = await import(...)` and a call to that name
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable`

#### Scenario: An interface member

- **GIVEN** a method with no caller whose name matches a member of an interface it implements
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names the interface member

#### Scenario: A re-export

- **GIVEN** a function with no caller that an index file re-exports
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names the re-export line

#### Scenario: A file that text search hides

- **GIVEN** the only call is in a tracked source file that contains a NUL byte
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable`

#### Scenario: A caller added after the build

- **GIVEN** an untracked file created after the last index build that calls the function
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable` and names the new call line

#### Scenario: A chain of dead functions

- **GIVEN** `a` calls `b`, nothing reaches `a`, and neither name appears anywhere else
- **WHEN** `verify_claim` checks `dead` on `b`
- **THEN** the verdict is `confirmed`, as `find_dead_code` reports

#### Scenario: A truly unused function

- **GIVEN** a function whose name appears only in its declaration, its own body and a comment, and that is not a liveness root
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `confirmed`

### Requirement: ImplicitCallsAreNeverProofOfAbsence

`dead` and `safe-to-change` SHALL NOT be `confirmed` for a Python dunder method, a method that
overrides or implements a type outside the index, a TypeScript or JavaScript method of an object
literal or a function assigned to a property, or a function whose only callers are module code in a
file that OpenLore cannot show is loaded. The answer SHALL be `unverifiable` and name the
reason.

#### Scenario: A protocol method

- **GIVEN** a class that defines `__eq__`, whose name appears nowhere else
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable`

#### Scenario: A library override

- **GIVEN** a class that extends a library class and overrides `render`
- **WHEN** `verify_claim` checks `safe-to-change` on `render`
- **THEN** the verdict is `unverifiable` and names the base class

#### Scenario: A method of an object handed to a host

- **GIVEN** an object literal with a method `renderCall`, passed to a plugin host's `registerTool`, and no other line naming `renderCall`
- **WHEN** `verify_claim` checks `dead` or `safe-to-change` on `renderCall`
- **THEN** the verdict is `unverifiable` and says it is a method of an object literal

#### Scenario: A standalone script

- **GIVEN** a helper called only from module code in a script that nothing imports and no manifest or config names
- **WHEN** `verify_claim` checks `dead` on the helper
- **THEN** the verdict is `unverifiable`

### Requirement: LivenessRootsAreNeverSafeToChange

`verify_claim` SHALL NOT confirm `safe-to-change` for a symbol in the liveness root set that
`dead` uses, such as a declared or framework route handler, an RPC handler, a deployed symbol, an
entry point or a config-invoked function. It SHALL answer `unverifiable` and name the root.

#### Scenario: A live route handler

- **GIVEN** `createOrder` serves `POST /v1/orders` and has no code caller
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names `POST /v1/orders`

#### Scenario: An entry point

- **GIVEN** a file that the package manifest's `bin` names, and a function in it
- **WHEN** `verify_claim` checks `safe-to-change` on that function
- **THEN** the verdict is `unverifiable` and names the manifest

### Requirement: ImpactAdviceFollowsTheSecondSource

When unexplained uses exist, `analyze_impact` and `blast_radius` SHALL set `complete` to `false`,
name the uses, and give no low-risk level or advice to change freely. The leaf and low-risk lists
SHALL NOT call such a symbol unreachable or safe to delete.

#### Scenario: Zero callers in the graph

- **GIVEN** a function with no resolved caller and five unexplained uses
- **WHEN** `analyze_impact` runs
- **THEN** `complete` is `false`, the five uses are counted, and the strategy does not say "refactor freely"

#### Scenario: The leaf list

- **GIVEN** the same function
- **WHEN** the leaf list is produced
- **THEN** it does not say the function is unreachable or safe to delete

### Requirement: ContractAndEndpointAbsenceIsNotAsserted

A contract finding and an `endpoint-consumed` claim SHALL say that no matched caller was found,
never that none exists. A source line that mentions the operation path SHALL be named as an
unmatched mention, matching segment by segment with `{param}` matching any segment. With such a
mention, `endpoint-consumed` SHALL be `unverifiable`.

#### Scenario: A client the extractor cannot read

- **GIVEN** a client posts to `/v1/orders` in a form the extractor cannot read, and the diff adds a required field
- **WHEN** the contract finding is produced
- **THEN** it names the client line as an unmatched mention and does not say there is no caller

#### Scenario: A parameter in the path

- **GIVEN** a client builds `` `/v1/orders/${id}` `` and the operation is `GET /v1/orders/{id}`
- **WHEN** `endpoint-consumed` is checked and no call edge exists
- **THEN** the verdict is `unverifiable` and names the client line

### Requirement: NextjsConventionFunctionsAreLivenessRoots

The system SHALL treat a top-level function as a liveness root when Next.js calls it by
convention: relative to the nearest Next.js app root above it (a `next.config.*` file, or `next` in
`dependencies` or `devDependencies`), its file is one Next.js reads, and the file exports it under a
name Next.js calls in that kind of file, or as (or inside) its default export where Next.js calls
that. The system SHALL NOT root an unexported or nested function, nor one outside a Next.js app.

#### Scenario: A page's data function is not dead

- **WHEN** `src/pages/users/[id].tsx` in an app whose `package.json` depends on `next` exports `getServerSideProps`
- **THEN** `verify_claim dead` is `refuted`, and `safe-to-change` is `unverifiable` and names the Next.js convention

#### Scenario: The same file outside a Next.js app

- **WHEN** no `next.config.*` file and no `next` dependency is found at the app root
- **THEN** no function in that file is rooted by this rule

### Requirement: NotApplicableIsNotIncomplete

A check with no input in the repository SHALL be reported as not applicable and SHALL NOT appear
in `checksIncomplete`. A check whose input exists but could not be read in full SHALL appear
there.

#### Scenario: No specifications

- **GIVEN** a repository with no spec source
- **WHEN** `verify_change` runs
- **THEN** `checksIncomplete` does not contain `check_spec_drift`

#### Scenario: An unreadable specification

- **GIVEN** a repository whose spec file cannot be read
- **WHEN** `verify_change` runs
- **THEN** `checksIncomplete` contains `check_spec_drift`

### Requirement: NotFoundNamesSkippedTrackedSource

When a symbol is not found, and its name appears in a git-tracked source file the walker skipped,
the answer SHALL name the file or folder and the skip reason, and the action that reaches it when
there is one. Every tool that reports a named symbol as absent from the code graph SHALL do this.
The skip reason SHALL name the layer that rejected the file, and an action SHALL be offered only
where it would actually reach the file.

#### Scenario: The tool whose purpose is this question

- **GIVEN** a symbol declared only in a tracked file the walk skipped
- **WHEN** `explain_retrieval_miss` answers `not-indexed` for it
- **THEN** the answer names the file, the reason and the action that reaches it

#### Scenario: The search that found nothing

- **GIVEN** a symbol declared only in a tracked file the walk skipped
- **WHEN** `search_code` matches nothing for that name
- **THEN** the empty answer carries the record of what was skipped, rather than reading as a
  finished one

#### Scenario: There is no retrieval index at all

- **GIVEN** a repository whose retrieval index has not been built
- **WHEN** `explain_retrieval_miss` answers `not-indexed` because nothing was looked up
- **THEN** the answer does not name a skipped file, because it did not look for one

#### Scenario: A task written in prose

- **GIVEN** a repository with skipped tracked source and a task such as `fix the iOS build`
- **WHEN** a tool reports no match for a phrase rather than for a named symbol
- **THEN** no file is named, because no symbol was named

#### Scenario: A source file skipped as binary

- **GIVEN** a function declared only in a tracked source file that contains a NUL byte
- **WHEN** `analyze_impact` is called for it
- **THEN** the answer names the file and says it was skipped as binary

#### Scenario: A symbol in an excluded folder

- **GIVEN** a function declared only in a tracked folder that `excludePatterns` names
- **WHEN** `verify_claim` is called for it
- **THEN** the answer names the folder and the `--include` flag

#### Scenario: No setting would lift the exclusion

- **GIVEN** a function declared only in a tracked file a `filePolicies` rule denies
- **WHEN** a tool reports it as absent from the code graph
- **THEN** the answer names `filePolicies` and offers no setting

#### Scenario: The record of what was skipped cannot be read

- **GIVEN** a present `skipped-source.json` that is unreadable, truncated or of another version
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer says the record could not be read, rather than that nothing was skipped

### Requirement: SkippedSourceAnswersClaimOnlyWhatWasRead

The answer SHALL name only files that could be this repository's own source, SHALL claim a textual
match at a line rather than a declaration, and SHALL say what its bounded lookup did not read.

An answer about one file the tool already read is not such an answer: it names that file and its
own cause. A record whose reason is not one the answer can explain SHALL be dropped rather than
restated.

#### Scenario: The symbol name appears in a spec file

- **GIVEN** a tracked `openspec/specs/x/spec.md` whose prose names the symbol
- **WHEN** a tool reports that symbol as absent from the code graph
- **THEN** the answer does not name the spec file

#### Scenario: The lookup could not read everything

- **GIVEN** more skipped records than the lookup reads, or a record whose file cannot be read
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer says how many such files it did not look at

### Requirement: SkippedSourceAnswersCarryOneActionAndNoCommonName

The answer SHALL carry exactly one action, and that action SHALL be one the named reason really
allows: a setting only where that setting lifts it, and otherwise what the cause itself permits —
reading the file, changing the rule that denied it, or granting the access it needs.

#### Scenario: The action takes effect by itself
- **GIVEN** a named file the `--include` flag would index
- **WHEN** a tool reports a symbol declared there as absent
- **THEN** the action is one command that both includes the file and re-analyzes, so it names no
  second step

#### Scenario: A gap with nothing to do about it

- **GIVEN** a named file whose skip reason no setting lifts, beside an incomplete git file list
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer carries one action, and no second one

#### Scenario: A rule the config lane cannot lift

- **GIVEN** a named file skipped because the repository's own `.gitignore` matches it
- **WHEN** a tool reports a symbol declared there as absent
- **THEN** the action is the trusted lane that can lift it, not a config setting that cannot

#### Scenario: A reason no setting lifts

- **GIVEN** a named file skipped for holding a NUL byte, behind a symlink, or in an unreadable
  directory
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the action is what that cause allows, and names no rule that was not named

#### Scenario: A lookup that read only part of the record

- **GIVEN** more skipped records than the lookup opens, on a repository whose git list was whole
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer still carries one action

### Requirement: SkippedSourceAnswersNameOnlyWhatTheyCanStand

A name that source holds as syntax or as a built-in type SHALL NOT be looked for. A reason SHALL
describe the layer that really rejected the file, for every lane that can write it. An incomplete
git file list SHALL be stated beside a named file as well as in place of one: one named file is
not evidence that the record is whole.

#### Scenario: A name every file contains

- **GIVEN** a repository with skipped tracked source
- **WHEN** a tool reports `string`, `export` or another such name as absent
- **THEN** the answer names no file

#### Scenario: A path OpenLore can never read
- **GIVEN** git tracks a path that is a pipe, a socket, a device or a symbolic link
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer names that path and what is wrong with it, rather than counting it among
  the files it could not examine and asking for a re-run that rewrites the same record

#### Scenario: Committed build output is not called this repository's source
- **GIVEN** more records under a folder named for build output than the lookup opens
- **WHEN** a tool reports a symbol absent from the code graph and no record's text holds the name
- **THEN** the answer does not count them as source files, does not advise indexing them, and
  says how many it did not look at

#### Scenario: A folder the walk does not open
- **GIVEN** a hand-written source file git tracks under a folder named for build output that git
  may not overrule, such as `dist/`
- **WHEN** a tool reports a symbol declared only there as absent
- **THEN** the answer names the file and the folder, rather than reading as "no such symbol"

#### Scenario: A folder pruned under a generated-file rule

- **GIVEN** tracked source under a folder called `assets.map`
- **WHEN** a tool reports a symbol declared there as absent
- **THEN** the reason says a rule matched the name of a folder above it, not that the file is a
  lock file or an archive

#### Scenario: A file named beside an incomplete list

- **GIVEN** an incomplete git file list and a skipped file whose text holds the name
- **WHEN** a tool reports that symbol as absent from the code graph
- **THEN** the answer names the file and says the list was incomplete

### Requirement: ProvenanceChecksAreBatched

One request SHALL resolve its git frame — the repository prefix and the base ref — once per
analyzed root, and SHALL then classify the provenance of all that root's files and directories with
at most two batched reads that git answered, each one `git status` and one `git diff`, whatever the
number of paths.

#### Scenario: Many decision files

- **GIVEN** a repository with 200 decision files
- **WHEN** `orient` runs
- **THEN** the git frame is resolved once, provenance then uses at most two batched reads, and each
  file has the same label as before

#### Scenario: The batch fails

- **GIVEN** git cannot answer
- **WHEN** provenance is classified
- **THEN** each affected path is `local-unreviewed`

### Requirement: ProvenanceReadsAreNoWiderThanTheQuestion

A read's pathspec SHALL name the paths that asked for it, each path named in the pathspec itself
rather than by its parent, so a question about a single path reads that path and its own subtree.

A batch of more than 64 paths MAY be rolled up to enclosing directories, one level at a time, and
to the analyzed root only when it cannot be rolled up further. Rolling up SHALL NOT change a label.

#### Scenario: One question is one narrow read

- **GIVEN** a request that asks for the provenance of a single path
- **WHEN** provenance is classified
- **THEN** the read is limited to that path and what lies under it — not to its parent, and not to
  the whole analyzed root — so a sibling folder's content is neither read nor able to change the
  answer

#### Scenario: More paths than the pathspec holds

- **GIVEN** a batch of more paths than one pathspec should name
- **WHEN** provenance is classified
- **THEN** the read widens to enclosing directories and every label is unchanged

### Requirement: ProvenanceLabelsMatchThePerPathAnswer

Labels SHALL equal the single-path result, except for a path shape that has no sound reading in the
analyzed root's frame, which SHALL be `local-unreviewed`. A path that cannot be classified SHALL be
`local-unreviewed`. A path SHALL be matched in every spelling git may report it under. A path SHALL
be asked about literally: a character git would read as a pattern SHALL NOT widen what the read
matches. A read whose output cannot be parsed SHALL be treated as a read that failed.

#### Scenario: A path shape with no sound reading

- **GIVEN** a requested path that is absolute in the running platform's own terms, climbs out of
  the analyzed root, or carries pathspec magic
- **WHEN** provenance is classified
- **THEN** the path is `local-unreviewed`, and no such shape is ever `reviewed-corpus`

#### Scenario: A name spelled in a different unicode normalization

- **GIVEN** a locally edited file whose name on disk is decomposed, in a repository where git
  reports precomposed names
- **WHEN** provenance is classified for the decomposed spelling
- **THEN** the file is `local-unreviewed`

### Requirement: ProvenanceComparesPathsInOneFrame

A read SHALL compare paths in one frame: the repository's, which is the frame `git status` reports
in, and the frame `git diff` reports in only when asked.

#### Scenario: The analyzed root is below the repository root

- **GIVEN** an analyzed root below the repository root, in a repository that configures
  `diff.relative`
- **WHEN** a file under the analyzed root differs from the base
- **THEN** that file is `local-unreviewed`, and content outside the analyzed root does not change
  its label

### Requirement: AProvenanceReadIsReusedOnlyWhileItHolds

A batched read describes one instant. A read git could not answer SHALL NOT be kept for the rest of
the request, and the number of failed reads one request pays for SHALL be bounded. A write SHALL
end the reuse of every read taken before it, in the writing request and in every other request in
flight, so no request reports fresh bytes as `reviewed-corpus`. The reads a write or a failure makes
necessary do not count against the two-read bound.

#### Scenario: The request writes repository content

- **GIVEN** a request that has already classified a path
- **WHEN** it writes a file and then asks for that file's provenance
- **THEN** the answer is `local-unreviewed`

#### Scenario: Another request writes while this one holds a read

- **GIVEN** two requests served at once, the first holding a read that covers a path
- **WHEN** the second writes repository content and the first then asks about that path
- **THEN** the first request reads again rather than answering from before the write

#### Scenario: A read git could not answer

- **GIVEN** a request whose first read failed
- **WHEN** it asks about a path again
- **THEN** the read is taken again rather than inherited, and the first failure labels no later path

### Requirement: AServedFileIsNeverLabelledFromBeforeItsOwnLastWrite

A file SHALL NOT be reported `reviewed-corpus` from a read taken before its own last
modification, whichever process made it. A directory's label describes the read's instant.

#### Scenario: Any other process edits a file mid-request

- **GIVEN** a request holding a read that found a file unchanged
- **WHEN** an editor or another tool saves that file, and the request then asks about it
- **THEN** the file is `local-unreviewed`

### Requirement: EveryProvenanceGitCommandIsBudgeted

Every git command the provenance check runs SHALL carry a time budget.

#### Scenario: git does not answer in time

- **GIVEN** a repository where a git command the check runs does not return
- **WHEN** provenance is classified
- **THEN** the command is given up on, the affected paths are `local-unreviewed`, and the request
  does not wait without bound

### Requirement: ReturnTypeChangesAreClassifiedByPosition

A wider return type SHALL be breaking. A narrower return type SHALL NOT be breaking for a function
or class method, and SHALL be breaking for a member of an interface or abstract class. `unknown`
and `any` SHALL count as the widest types.

#### Scenario: A wider return type

- **GIVEN** an exported function changes from `string` to `string | null`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

#### Scenario: A narrower return type

- **GIVEN** an exported function changes from `Promise<unknown>` to `Promise<{ total: number }>`
- **WHEN** its signature change is classified
- **THEN** it is non-breaking

#### Scenario: An interface member narrows

- **GIVEN** an exported interface method changes from `string | number` to `string`
- **WHEN** its signature change is classified
- **THEN** it is breaking

#### Scenario: An interface member widens

- **GIVEN** an exported interface method changes from `string` to `string | null`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

### Requirement: ASignatureIsParsedAsWrittenOrNotAtAll

A signature SHALL be split into parameters and a return type with string and template literals
skipped, exactly as the extractor that stores it skips them: a `)`, `,` or `<` inside `')'` is not
a bracket. A parameter group that belongs to the declaration's TYPE ANNOTATION
(`const f: (q: string) => T = …`) SHALL NOT be read as the declaration's own — unless the
declaration is an arrow function, whose parameters are written plainly after the `=`. A leading
decorator's argument list SHALL NOT be read as the parameter list. A function-type alias's return
type SHALL be read after its arrow; any other alias body SHALL be reported unparsed. An arrow
function's one-line body SHALL NOT be stored as its return type, and where SEVERAL top-level
arrows could be the body separator — an unparenthesized function-type return, a curried body — the
signature SHALL be reported unparsed rather than cut at a guess. A `${…}` hole in a template is
code and SHALL NOT end the template; a `//` comment, whose extent a one-line signature does not
record, SHALL make the signature unparsed.

Where several top-level arrows could be the body separator, or the body is a type alias this
reader does not model, the PARAMETERS SHALL still be compared and only the return type withheld —
and a change behind that withholding SHALL be disclosed, never passed over as no change. The
declaration's own TYPE ANNOTATION SHALL be compared: a change to it is unprovable, because the
named type is not resolved here, but it SHALL NOT be invisible.

Two signatures that are equal SHALL report no change, marked or not: equal text is not evidence of
a change, and a reason here would record a surface change for a byte-identical signature. A
signature stored only up to a cut SHALL instead be disclosed on the confidence boundary.

Mutual containment SHALL be the same type unless exactly one of the two proofs leans on `any`, in
which case the other names the direction: `any` to `unknown` is a widening, breaking for a caller,
while the reverse and two spellings of one type are the same type. Unsoundness through a writable
container is SYMMETRIC and SHALL NOT be read as a direction — reading it as one reported `any[]` to
`unknown[]` as the same type. For a PARAMETER, a
narrowing SHALL be breaking however its containment was proven; the soundness rule is a
return-position rule. A rest parameter SHALL absorb the positional parameters from its own index
on, so none of them is reported removed, and its element type SHALL NOT be compared against a
positional type.

Not assessed, each the behaviour before this change and not fixed here: the members of an exported
interface are not themselves compared — only the interface's own declaration line is — so a change
to a member produces no change at all; and an exported type alias is not part of the compared
surface at all.

A member of an exported `interface` or `abstract class` SHALL be CLASSIFIED, not merely counted.
For such a member the declaration IS the contract, so the rule codes (`param-removed`,
`param-required-added`, `return-type-narrowed`, …) SHALL carry the verdict and the member SHALL
NOT also be counted as not assessed — a change the answer states is no longer a gap. The reported
symbol SHALL be qualified by its owner (`Repo.find`), because the member name alone does not say
which owner changed.

Where the member pass classifies every difference in an owner's declaration, that declaration
SHALL NOT also be disclosed as an unassessed in-place change. Suppression SHALL be residual: the
classified member declarations are removed from both sides, and only identical remaining text
proves the pass explained everything. A residual that still differs — a property, an added member,
a changed `extends` clause — SHALL stay disclosed.

A member of a CONCRETE class SHALL be classified by what its owner is. A declaration an
IMPLEMENTER must match is a member of an `interface` or of an `abstract` class; a concrete class
owns its implementation, so its member is not one, and narrowing the return type of one SHALL NOT
be reported `breaking` with `return-type-narrowed`. That code asserts an implementer must match,
and an operator whose `enforcement.policy` gates on its `error` severity would block a release
over an edit no implementer can break on. Neither SHALL it be reported safe: the class can be
subclassed, and an override must still return an assignable type. It SHALL be
`potentially-breaking` with `signature-unprovable`, naming the override as the thing that may
break and saying this reader cannot see whether one exists. A removed parameter still breaks the
method's callers whatever owns it.

Where the owner's kind is NOT given, the older reading SHALL stand, so no answer moves for a
declaration whose owner is unknown. An `abstract` modifier SHALL outrank the owner's kind.

A property's two accessors share a NAME, so a reported member SHALL be qualified by its accessor
keyword (`Both.get w`, `Both.set w`) or the two halves report as one symbol twice.

Still counted and not classified: a member ADDED or REMOVED (no pair to compare, and no rule code
in the closed set says a member went away), and a member in a language whose signatures are not
parsed. The disclosure for those SHALL NOT say that members are not in the compared set, which
stopped being true when they became classified; it SHALL name the remaining gap instead.

An OVERLOAD SET SHALL be classified head by head, not disclosed, wherever its heads can be
paired. The heads are the whole public contract: the implementation signature cannot be called, so
a change to it alone SHALL say nothing — reporting it would name a break no consumer can observe.
The set SHALL take the class of its WORST head, and each reason SHALL name which head it came
from. No new graph node is required or created for this: a head's text is already read here, and a
bodiless head SHALL NOT become a graph node, because a graph node is the unit of CALLABLE code and
N nodes for one callable would multiply the targets every fan-in count, reachability walk and
coverage answer sees.

The disclosure SHALL stand instead of a verdict where the heads cannot be paired: when the two
sides hold different numbers of declarations (a head was added or removed, and whether a REMAINING
head still accepts the calls that resolved to the lost one cannot be read from the text), when a
declaration of another meaning under the name also changed (a merged `interface` or `namespace`
block is not a function signature, and these rules do not describe one), or when this reader did
not read the declarations whole. Guessing in any of those cases would be the false proven verdict
this reader exists to avoid.

A property's getter and setter SHALL each be their own declaration. They share a name, so keying
either the graph node or the compared member signature by name alone collapsed them: only the
later of the two was kept, and a change to the other was disclosed as nothing at all — a positive
verdict beside a gap the answer did not name. Both SHALL be keyed per declaration, so a change to
either is disclosed exactly as a change to any other member is. Member COMPATIBILITY is still not
assessed; what is fixed is that the gap is now named rather than silent.

#### Scenario: One overload head loses a parameter

- **GIVEN** an overload set whose first head drops its second parameter
- **WHEN** the set's change is classified
- **THEN** it is breaking with `param-removed`, and the reason names overload 1

#### Scenario: Only the implementation signature changed

- **GIVEN** an overload set whose heads are untouched and whose implementation signature changed
- **WHEN** the set's change is classified
- **THEN** nothing is reported for the name

#### Scenario: A head was removed

- **GIVEN** an overload set that loses one of its heads
- **WHEN** the set's change is classified
- **THEN** it stays `potentially-breaking` with `signature-unprovable`

#### Scenario: A parameter removed behind a string-literal default

- **GIVEN** `function wrap(close: string = ')', extra: number): string` loses `extra`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `param-removed`

#### Scenario: A hardening edit from any

- **GIVEN** an exported function's return type changes from `any` to `unknown`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

#### Scenario: Two spellings of one type

- **GIVEN** a parameter changes from `Array<string>` to `string[]`
- **WHEN** its signature change is classified
- **THEN** it is non-breaking, and the version bump is not withheld

#### Scenario: A return type that could be read two ways

- **GIVEN** `const f = (a: number, c: number): (x: number) => void => cb` loses `c`
- **WHEN** its signature change is classified
- **THEN** it is breaking with code `param-removed`, and the unread return type is disclosed as not assessed

#### Scenario: A declared type replaced

- **GIVEN** `const handler: RequestHandler = (req, res) =>` becomes `const handler: ErrorRequestHandler = (req, res) =>`
- **WHEN** its signature change is classified
- **THEN** it is potentially-breaking, with code `signature-unprovable`

#### Scenario: A hardening edit inside an array

- **GIVEN** an exported function's return type changes from `any[]` to `unknown[]`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

#### Scenario: A changed file in a language the classifier does not read

- **GIVEN** a diff that changes an exported Go function
- **WHEN** the public surface is certified
- **THEN** the verdict is not `non-breaking`, the bump is withheld, and `confidenceBoundary.complete` is false

#### Scenario: A narrowed array parameter

- **GIVEN** a parameter changes from `(string | number)[]` to `string[]`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `param-type-narrowed`

#### Scenario: Positional parameters replaced by a rest parameter

- **GIVEN** `f(a: number, b: number)` becomes `f(...args: number[])`
- **WHEN** its signature change is classified
- **THEN** no parameter is reported removed, and the rest-parameter change is disclosed as unprovable

#### Scenario: A Python def loses `async`

- **GIVEN** `async def run(a: int) -> None` becomes `def run(a: int) -> None`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `async-changed`, because a Python return annotation names the awaited type and never the coroutine

#### Scenario: A function with no written return type loses `async`

- **GIVEN** `export async function run(a: number)` becomes `export function run(a: number)`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `async-changed`

#### Scenario: A TypeScript function keeps its written promise return type and loses `async`

- **GIVEN** `export async function run(a: number): Promise<void>` becomes `export function run(a: number): Promise<void>`
- **WHEN** its signature change is classified
- **THEN** no `async-changed` code is reported, because the written return type is the whole contract a caller reads and it did not change

### Requirement: PythonParameterKindsAreReadAsKinds

`*` and `/` in a Python parameter list are MARKERS, not parameters, and SHALL NOT be compared as
parameters. The classifier SHALL align positional-only and positional-or-keyword parameters BY
POSITION, keyword-only parameters BY NAME, and `*args`/`**kwargs` by PRESENCE; it SHALL NOT classify
a `*args` or `**kwargs` parameter as required. A parameter present under one name on both sides
whose KIND changed SHALL be reported as its own finding and SHALL be excluded from both alignments,
and SHALL be `breaking` with code `param-kind-narrowed` exactly when the call forms its new kind
admits do not include every form its old kind admitted.

#### Scenario: A bare `*` marker is not a parameter

- **GIVEN** `def mix(a, *, b)` becomes `def mix(a, c, b)`
- **WHEN** the signature change is classified
- **THEN** it is breaking because required parameter `c` was added, and no reason names `*` as a parameter

#### Scenario: A parameter becomes keyword-only

- **GIVEN** `def kwonly(a, b)` becomes `def kwonly(a, *, b)`
- **WHEN** the signature change is classified
- **THEN** it is breaking with code `param-kind-narrowed`, naming `b` and the call form that breaks, and no parameter is reported added

#### Scenario: A keyword-only parameter becomes positional-or-keyword

- **GIVEN** `def f(a, *, b)` becomes `def f(a, b)`
- **WHEN** the signature change is classified
- **THEN** it is not breaking, because every existing call spelling still works

#### Scenario: Keyword-only parameters are reordered

- **GIVEN** `def f(a, *, b, c)` becomes `def f(a, *, c, b)`
- **WHEN** the signature change is classified
- **THEN** it is not breaking, because a keyword-only parameter is addressed by name

#### Scenario: `**kwargs` is never required

- **GIVEN** `def varargs(a, *args, **kw)` becomes `def varargs(a, b, *args, **kw)`
- **WHEN** the signature change is classified
- **THEN** it is breaking because required parameter `b` was added, and no reason calls `**kw` required or added

#### Scenario: `**kwargs` is removed

- **GIVEN** `def f(a, **kw)` becomes `def f(a)`
- **WHEN** the signature change is classified
- **THEN** it is breaking, because a caller passing extra keyword arguments breaks

### Requirement: TypeParametersArePartOfTheComparedSignature

A declaration's type-parameter list SHALL be part of the compared signature. The explicit
type-argument counts a list admits SHALL be read as `[required, total]`, with the omit-everything
call always legal and therefore outside that range; a change SHALL be `breaking` with code
`type-param-narrowed` when a count the old list admitted the new one does not. A type parameter's
CONSTRAINT SHALL be compared by POSITION, an absent constraint read as the implicit `unknown`, and
SHALL be `breaking` with the same code unless the new constraint admits every type the old one did.
A type parameter's DEFAULT SHALL be compared BY NAME and, when it changes, SHALL be
`potentially-breaking` with code `signature-unprovable`, because whether a caller observes it
depends on the call site. Two declarations that differ only in their type parameters SHALL NOT be
classified `non-breaking` with no reason.

#### Scenario: A type-parameter constraint stops admitting a type

- **GIVEN** `function wide<T extends string>(a: T): T` becomes `function wide<T extends number>(a: T): T`
- **WHEN** the signature change is classified
- **THEN** it is breaking with code `type-param-narrowed`

#### Scenario: A type parameter is added without a default

- **GIVEN** `function f<T>(a: T): T` becomes `function f<T, U>(a: T): T`
- **WHEN** the signature change is classified
- **THEN** it is breaking with code `type-param-narrowed`, because a caller writing one explicit type argument breaks

#### Scenario: A type parameter is added with a default

- **GIVEN** `function f<T>(a: T): T` becomes `function f<T, U = string>(a: T): T`
- **WHEN** the signature change is classified
- **THEN** it is not breaking, because every explicit type-argument count the old list admitted the new one admits

#### Scenario: A type-parameter constraint is widened or removed

- **GIVEN** `function f<T extends string>(a: T): T` becomes `function f<T>(a: T): T`
- **WHEN** the signature change is classified
- **THEN** it is not breaking, because the implicit `unknown` admits every type the constraint did

#### Scenario: A type-parameter default changes

- **GIVEN** `function f<T = string>(): T` becomes `function f<T = number>(): T`
- **WHEN** the signature change is classified
- **THEN** it is potentially-breaking with code `signature-unprovable`, and is never reported as having no observable effect

#### Scenario: A defaulted type parameter moves position

- **GIVEN** `function f<T = string>(): T` becomes `function f<U, T = string>(): T`
- **WHEN** the signature change is classified
- **THEN** no default change is reported, because `T` keeps its default and the position it moved to is the arity rule's business

### Requirement: APayloadVerdictNeedsAProvenOperation

A client call whose HTTP method the reader withholds matches every method declared on its path, so
the operation it was paired with is not proven to be the one it calls. Its request body SHALL NOT
be read against that operation's requirements, and the site SHALL be disclosed as not assessed.
The stated reason SHALL name the READER's limit, not a shape of the source: the method is withheld
for several different causes, and a reason naming only one of them told the agent to make the
method a literal where it already was one.

Not assessed: a call whose url is not a literal, and a call through a wrapper the file defines or a
client this reader does not know, are not counted among the call sites at all. The stated note
SHALL say so — the list of call sites is a lower bound on the calls that exist, never a proven
absence. The plain-text rendering SHALL carry the not-assessed sites and the boundary, so the
findings never read as the whole answer.

#### Scenario: A call through the file's own wrapper

- **GIVEN** a file declares `fetch` itself and calls `fetch('/orders', { verb: 'POST' })`, and the specification declares `GET /orders` and `POST /orders`
- **WHEN** the service contract is certified
- **THEN** no payload finding is made, and the site is listed as not assessed because the reader does not read that call's method as a literal

### Requirement: TestBriefingsCoverOnlyCode

The line that says no test asserts on a file's symbols SHALL count only code symbols. A file that
holds only contract or infrastructure declarations SHALL NOT produce the line.

#### Scenario: An API specification

- **GIVEN** an agent is about to edit `openapi.yaml`
- **WHEN** the before-edit hook runs
- **THEN** it prints no line about tests that assert on its symbols

### Requirement: OwnershipEvidenceJoinsExistingConclusions

`blast_radius` SHALL report the declared owners of a diff's changed files and affected-caller files
in an `ownership` field, as names and file counts with no score, and `verify_change` SHALL show the
owners to raise the change to. No tool SHALL be added for this. The system SHALL register an
advisory `unowned-critical-path` finding code, emitted when the diff changes a symbol that carries
the existing `hub` or `chokepoint` label in a file no CODEOWNERS rule covers. When no CODEOWNERS
file exists, `ownership` SHALL state that ownership was not assessed, and the finding SHALL NOT be
emitted. The finding SHALL be emitted only when the file is certainly uncovered and the symbol is
proven changed; a file whose owner is not certain SHALL be counted as not assessed. An owner SHALL
be served only when it is a handle or an email address, and a handle that reads like an instruction
SHALL be withheld.

#### Scenario: A change that crosses owners names them

- **GIVEN** a diff whose changed and affected files resolve to `@org/api-team` and `@org/infra`
- **WHEN** `blast_radius` and `verify_change` run
- **THEN** `ownership` names both owners with their file counts, and the `verify_change` receipt
  lists both under "raise to"

#### Scenario: A changed hub with no owner is an advisory finding

- **GIVEN** a diff that changes a function labeled `hub`, in a file no rule matches
- **WHEN** `blast_radius` runs
- **THEN** an `unowned-critical-path` finding names the symbol and file, and it is advisory unless
  the enforcement policy says otherwise

#### Scenario: No CODEOWNERS is not "unowned"

- **GIVEN** a repository with no CODEOWNERS file
- **WHEN** `blast_radius` runs
- **THEN** `ownership` says "not assessed (no CODEOWNERS)" and no finding is emitted

### Requirement: ProvenNeutralEditsAreCountedAndStated

`blast_radius` and `verify_change` SHALL report how many touched symbols are proven
behavior-neutral: symbols whose text differs from the base while their normalized content hash is
equal. The count SHALL appear in `changeGranularity.provenNeutral` with a bounded sample, and
`verify_change` SHALL carry one `info` item when the count is above zero. A symbol in a file kept
whole SHALL NOT be counted, and SHALL remain reported as not assessed. The count SHALL NOT change
which symbols are seeded or which tests are selected.

#### Scenario: A mixed diff states the neutral part

- **WHEN** a diff re-indents 30 functions and changes one operator in one of them
- **THEN** `blast_radius` seeds that one function and reports 29 proven-neutral symbols

#### Scenario: A whole diff is proven neutral

- **WHEN** `verify_change` runs on a diff of only comment and layout edits in hashed languages
- **THEN** the receipt has one `info` item that says the diff is proven behavior-neutral, with the symbol and file counts

#### Scenario: What cannot be hashed is not neutral

- **WHEN** a changed file has a parse error or its language is not hashed
- **THEN** its symbols add nothing to the count and the file is listed as not assessed

#### Scenario: String contents are behavior

- **WHEN** an edit changes only the inside of a string literal
- **THEN** the symbol is reported as changed, not as proven neutral

#### Scenario: The whole-diff wording needs every file

- **WHEN** a diff holds a proven-neutral file and one more changed file of any kind, an untracked file included
- **THEN** the `info` item states the count of proven-neutral symbols and does not say the diff is neutral

#### Scenario: A symbol seeded for another reason is not counted

- **WHEN** a symbol changes only in layout, and it names a changed symbol or holds a dynamic-dispatch site
- **THEN** it stays seeded and is not counted as proven neutral

#### Scenario: The before-stop receipt says it once

- **WHEN** the before-stop hook runs twice in one session with the same neutral counts
- **THEN** the item is printed the first time only

### Requirement: BlastRadiusNamesDatastoreAccessWithDisclosedConfidence

`blast_radius` SHALL report, in a `datastoreAccess` field, the tables and columns that each changed
function reads or writes, each site with file, line, access class (`read`, `write`, `ddl`) and
confidence (`resolved`, `partial`, `unresolvable`). Sites it cannot resolve and files it cannot
scan SHALL be counted and located in `datastoreNotAssessed`. The facts SHALL come from static
extraction only, and no new tool SHALL be added for this answer.

#### Scenario: A changed writer names its table

- **WHEN** the diff edits a function that writes the `orders` table through a supported ORM
- **THEN** `blast_radius` lists `orders` under `datastoreAccess` for that function with file, line and access class `write`

#### Scenario: A query built at run time is disclosed

- **WHEN** a changed function issues a query whose table name is assembled at run time
- **THEN** the site appears in `datastoreNotAssessed` with its file and line
- **AND** the answer does not state that the function touches no table

#### Scenario: Wildcard selection does not claim columns

- **WHEN** a read site selects all columns of a table
- **THEN** the site is reported as a table-level read with its columns stated as unknown

### Requirement: VerifyChangeReportsMigrationTargetsStillInUse

When the diff drops or narrows a table or column, in a raw SQL migration file or a supported ORM
model, `verify_change` SHALL emit the advisory finding `migration-target-still-used` for each
target that still has an access site, naming the functions with file and line and the reaching
tests. The join is a name-based lower bound: a target with no site SHALL read "no reference found
in the index", never "unreferenced". A target that no resolved site names, while a site exists that
could name it (a table-level site, a site with no proven table, or SQL text that holds the name),
SHALL read "not assessed". SQL text in a string literal SHALL NOT be parsed.

#### Scenario: A dropped column names its surviving readers

- **WHEN** a migration in the diff drops a column that three indexed functions still read
- **THEN** `verify_change` reports one `migration-target-still-used` finding that names the three functions with file and line and the reaching tests

#### Scenario: The ORM path reaches the same conclusion

- **WHEN** the diff removes a field from a supported ORM model and code still reads that field
- **THEN** the same finding is reported for the removed field

#### Scenario: SQL text that holds the name is not a use

- **WHEN** a migration drops a column and a string literal holds a SQL statement with that column's name
- **THEN** the literal is counted on the target as not assessed
- **AND** it is not listed as a site that uses the column

#### Scenario: An unreadable statement is not safe

- **WHEN** a migration contains a statement the scanner does not recognize
- **THEN** the statement is counted in `datastoreNotAssessed`
- **AND** no claim is made that the migration is safe

### Requirement: AbsentSpecSourceIsDisclosedNotAnErrorOrASilentZero

When no spec source is found, every spec-dependent answer SHALL say `no spec source found`, give
the machine-readable reason `no-spec-source`, and list the source kinds it looked for. It SHALL NOT
return a bare empty list or a zero that reads as a measurement, and SHALL NOT tell the user to run
`openlore generate`. Existing response keys SHALL keep their names. Answers computed from code,
tests and decisions SHALL be returned in full.

#### Scenario: orient in a repository with no spec source

- **GIVEN** a repository with no spec source and a built index
- **WHEN** an agent calls `orient`
- **THEN** the response has its usual functions, callers and insertion points
- **AND** `specDomains` is empty and `specSources` reports `found: []` with the kinds looked for

#### Scenario: Scenario coverage is not reported as 0%

- **GIVEN** a repository with no spec source
- **WHEN** an agent calls `get_test_coverage`
- **THEN** `coveragePercent` is `null` with the reason `no-spec-source`, not `0`
- **AND** a `note` says `no spec source found` and names the kinds looked for

#### Scenario: Spec search and drift do not point at an LLM step

- **GIVEN** a repository with no spec source
- **WHEN** an agent calls `search_specs`, `list_spec_domains`, `get_spec` or `check_spec_drift`
- **THEN** each response carries the reason `no-spec-source`
- **AND** no response text contains `openlore generate`

#### Scenario: A repository with OpenSpec is unchanged

- **GIVEN** a repository with an `openspec/specs/` corpus
- **WHEN** the same tools are called
- **THEN** their responses are the same as before this requirement, with no `specSources` field
  added to `orient`

### Requirement: SourceWithoutCodeAnchorsIsNamedNotAssessed

When a spec source is found and it has no code anchor (Spec Kit, BMAD, ADR folders, Markdown
requirements), an answer that needs a code anchor SHALL say
`not assessed: source has no code anchors`, give the machine-readable reason
`source-has-no-code-anchors`, and name the sources found and the sources looked for. `orient`
SHALL advise a spec drift check only when the repository has an OpenSpec corpus.

#### Scenario: A source without code anchors is named, not called none

- **GIVEN** a repository whose only spec sources are Spec Kit files and an ADR folder
- **WHEN** an agent calls `check_spec_drift`, `get_mapping` or `get_test_coverage`
- **THEN** the response says `not assessed: source has no code anchors`
- **AND** `specSources` names the sources found and the sources looked for
- **AND** no response text contains `no spec source found`

#### Scenario: orient gives no drift step without an OpenSpec corpus

- **GIVEN** a repository with Spec Kit files and no OpenSpec corpus
- **WHEN** an agent calls `orient`
- **THEN** `nextSteps` and `suggestedTools` do not name `check_spec_drift`

### Requirement: CallSiteUsageProfileIsDescriptive

`orient` SHALL carry a `callProfile` for each target function whose resolved call sites meet the
existing style evidence floor: counts of argument number, named options passed, result use, and
enclosing `try`, with up to three example call sites as `file:line`. `blast_radius` SHALL carry the
same profile for a changed function whose parameter list differs from the merge-base. The profile
SHALL report observed counts only, never a correctness judgment. Below the floor, or in an
unsupported language, the field SHALL be absent. A site that cannot be counted for a facet, or that
is reached only through a synthesized or name-only edge, SHALL be disclosed as a count and not
guessed.

#### Scenario: The agent sees how the codebase calls the function

- **GIVEN** a function with twenty resolved call sites, seventeen that pass `timeout` and all awaited
- **WHEN** `orient` runs for a task that targets it
- **THEN** `callProfile` reports `timeout` in 17/20 and awaited in 20/20, with example call sites

#### Scenario: Thin evidence yields no profile

- **GIVEN** a function with two call sites
- **WHEN** `orient` runs
- **THEN** the function has no `callProfile`

#### Scenario: A signature change shows the callers' shape

- **GIVEN** a diff that adds a required parameter to a function with enough call sites
- **WHEN** `blast_radius` runs
- **THEN** the changed function carries `callProfile`, and a call site with spread arguments is
  counted as uncountable for argument number

## Decisions

### verify_change keeps a disclosed fallback for an explicit base that does not resolve

**Status:** Approved
**Date:** 2026-11-29
**ID:** b67e96a5

verify_change is an advisory receipt, not a certificate: an unresolvable baseRef falls back to the base blast_radius resolves (main, master, HEAD~1) and a boundary names both the requested and the resolved base, so the agent still gets the breaks of its diff. The certificates it composes (certify_public_surface, certify_service_contract) are fatal on a bad base only because a verdict against an unasked base is not a certificate; inside verify_change they receive the already-resolved base, so the fallback is disclosed once. Considered: fatal, as certify_public_surface; rejected because the hook's session baseline is always resolvable and a fatal error would drop every other check's findings for a typo.

**Consequences:** An unresolvable `baseRef` is a boundary on the receipt, never an error; `certify_public_surface` and `certify_service_contract` keep their fatal default when called directly.
