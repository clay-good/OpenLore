# Cli Specification

## Purpose

The `openlore` command surface (install, analyze, orient, mcp, serve, doctor, decisions, enforce,
review, update, hook, …), its exit-code and output contracts, its progress rendering, and the agent
wiring that `openlore install` writes.

## Requirements

### Requirement: User-wide local embedding opt-in

`openlore embed --local --global` SHALL save the local embedding default in the user-wide
configuration without requiring a project or rebuilding its index. `--off --global` SHALL
write `embedding: null`. Both SHALL preserve unrelated settings and refuse malformed settings.

#### Scenario: Enable a user default
- **GIVEN** no initialized project and an existing user configuration
- **WHEN** the user runs `openlore embed --local --global`
- **THEN** only the user embedding preference is replaced and project configuration is unchanged

**Implementation**: `src/cli/commands/embed.ts`.


### Requirement: Start

The system SHALL starts a new spinner with a message.

#### Scenario: SpinnerStarted
- **GIVEN** ProgressIndicator is enabled
- **WHEN** start is called with a message
- **THEN** Spinner is started with the provided message

### Requirement: Update

The system SHALL updates the spinner text.

#### Scenario: SpinnerUpdated
- **GIVEN** Spinner is active
- **WHEN** update is called with a message
- **THEN** Spinner text is updated with the provided message

### Requirement: Succeed

The system SHALL marks the current task as successful.

#### Scenario: TaskSucceeded
- **GIVEN** Spinner is active
- **WHEN** succeed is called with a message
- **THEN** Spinner is marked as succeeded with the provided message

### Requirement: Fail

The system SHALL marks the current task as failed.

#### Scenario: TaskFailed
- **GIVEN** Spinner is active
- **WHEN** fail is called with a message
- **THEN** Spinner is marked as failed with the provided message

### Requirement: Warn

The system SHALL shows a warning.

#### Scenario: WarningShown
- **GIVEN** Spinner is active
- **WHEN** warn is called with a message
- **THEN** Warning is shown with the provided message

### Requirement: Info

The system SHALL shows an info message.

#### Scenario: InfoMessageShown
- **GIVEN** Spinner is active
- **WHEN** info is called with a message
- **THEN** Info message is shown with the provided message

### Requirement: Stop

The system SHALL stops the spinner without a status.

#### Scenario: SpinnerStopped
- **GIVEN** Spinner is active
- **WHEN** stop is called
- **THEN** Spinner is stopped without a status

### Requirement: Updateanalysis

The system SHALL updates analysis progress.

#### Scenario: AnalysisProgressUpdated
- **GIVEN** Analysis progress is provided
- **WHEN** updateAnalysis is called with progress
- **THEN** Analysis progress is updated with the provided details

### Requirement: Updategeneration

The system SHALL updates generation progress.

#### Scenario: GenerationProgressUpdated
- **GIVEN** Generation progress is provided
- **WHEN** updateGeneration is called with progress
- **THEN** Generation progress is updated with the provided details

### Requirement: Updatewriting

The system SHALL updates file writing progress.

#### Scenario: WritingProgressUpdated
- **GIVEN** Writing progress is provided
- **WHEN** updateWriting is called with progress
- **THEN** Writing progress is updated with the provided details

### Requirement: Verboselog

The system SHALL logs a verbose message.

#### Scenario: VerboseMessageLogged
- **GIVEN** Verbose mode is enabled
- **WHEN** verboseLog is called with a message
- **THEN** Verbose message is logged

### Requirement: Getlogs

The system SHALL gets all logs for saving.

#### Scenario: LogsRetrieved
- **GIVEN** Logs are available
- **WHEN** getLogs is called
- **THEN** All logs are returned

### Requirement: Createprogress

The system SHALL creates a new progressindicator instance.

#### Scenario: ProgressindicatorCreated
- **GIVEN** Options are provided
- **WHEN** createProgress is called with options
- **THEN** A new ProgressIndicator instance is created with the provided options

### Requirement: Shownextsteps

The system SHALL shows suggestions for next steps based on the current state.

#### Scenario: NextStepsShown
- **GIVEN** Options are provided
- **WHEN** showNextSteps is called with options
- **THEN** Suggestions for next steps are shown based on the provided options

### Requirement: Showgenerationsuccess

The system SHALL shows a success message with details about the generation.

#### Scenario: SuccessMessageShown
- **GIVEN** Options are provided
- **WHEN** showGenerationSuccess is called with options
- **THEN** A success message is shown with the provided details

### Requirement: Showanalysissuccess

The system SHALL shows a success message with details about the analysis.

#### Scenario: SuccessMessageShown
- **GIVEN** Options are provided
- **WHEN** showAnalysisSuccess is called with options
- **THEN** A success message is shown with the provided details

### Requirement: Showverificationsuccess

The system SHALL shows a success message with details about the verification.

#### Scenario: SuccessMessageShown
- **GIVEN** Options are provided
- **WHEN** showVerificationSuccess is called with options
- **THEN** A success message is shown with the provided details

### Requirement: Promptoverwrite

The system SHALL prompts user to choose how to handle existing spec files.

#### Scenario: FileExists
- **GIVEN** A spec file already exists at the specified path
- **WHEN** promptOverwrite is called
- **THEN** User is presented with options to backup-replace, merge, skip, or skip-all

### Requirement: Confirmoverwriteall

The system SHALL confirms with user before overwriting multiple files.

#### Scenario: MultipleFilesExist
- **GIVEN** Multiple spec files already exist
- **WHEN** confirmOverwriteAll is called
- **THEN** User is asked to confirm overwriting all files

### Requirement: Confirmlonganalysis

The system SHALL confirms with user before starting a long analysis process.

#### Scenario: LargeCodebase
- **GIVEN** A large number of files need to be analyzed
- **WHEN** confirmLongAnalysis is called
- **THEN** User is warned about the duration and asked to confirm

### Requirement: Confirmgeneration

The system SHALL confirms with user before starting generation with llm.

#### Scenario: GenerationReady
- **GIVEN** Generation is about to begin
- **WHEN** confirmGeneration is called
- **THEN** User is shown model and token estimate and asked to confirm

### Requirement: Promptapikey

The system SHALL prompts user to enter api key when not found in environment.

#### Scenario: MissingApiKey
- **GIVEN** No API key is found in environment variables
- **WHEN** promptApiKey is called
- **THEN** User is instructed to get an API key and prompted to enter it

### Requirement: Selectprovider

The system SHALL allows user to select llm provider when multiple are available.

#### Scenario: MultipleProviders
- **GIVEN** Multiple LLM providers are available
- **WHEN** selectProvider is called
- **THEN** User is presented with options to choose between providers

### Requirement: Selectsamplecount

The system SHALL allows user to select number of files to verify.

#### Scenario: VerificationNeeded
- **GIVEN** Verification is about to begin
- **WHEN** selectSampleCount is called
- **THEN** User is presented with options for sample size

### Requirement: Promptcontinueaftererror

The system SHALL prompts user to continue after a partial failure.

#### Scenario: PartialFailure
- **GIVEN** An error occurred during processing
- **WHEN** promptContinueAfterError is called
- **THEN** User is shown error and asked if they want to continue

### Requirement: Selectdomains

The system SHALL allows user to select domains to generate specs for.

#### Scenario: DomainsAvailable
- **GIVEN** Multiple domains are available for spec generation
- **WHEN** selectDomains is called
- **THEN** User is presented with options to select domains

### Requirement: Isinteractive

The system SHALL checks if the application is running in interactive mode.

#### Scenario: CheckInteractiveMode
- **GIVEN** The application is running
- **WHEN** isInteractive is called
- **THEN** Returns whether the application is in interactive mode

### Requirement: Setinteractivemode

The system SHALL enables or disables interactive mode.

#### Scenario: ToggleInteractiveMode
- **GIVEN** The application is running
- **WHEN** setInteractiveMode is called
- **THEN** Sets the interactive mode to the specified value

### Requirement: ScipIsAOnewayExportNotARoundtripFormat

The system SHALL export call-graph data in SCIP format as a one-way snapshot without importing or depending on external SCIP indices.

> Decision recorded: 540e8fa7
> Date: 2026-06-01

#### Scenario: SCIP export is a one-way snapshot

- **WHEN** call-graph data is exported in SCIP format
- **THEN** the export completes without importing or depending on any external SCIP index

### Requirement: McpExposesACuratedNavigationToolPresetNotAll45Tools

The system SHALL support a --preset navigation flag on the MCP server that exposes only the curated graph-traversal tool surface (orient, search_code, get_subgraph, trace_execution_path, analyze_impact, suggest_insertion_points, get_function_skeleton, get_landmarks, get_map, find_path).

> Decision recorded: c04f2b0c
> Date: 2026-06-01

#### Scenario: The navigation preset exposes only the curated surface

- **WHEN** the MCP server starts with `--preset navigation`
- **THEN** tools/list contains only the curated graph-traversal tools, not the full registry

### Requirement: SerializeDecisionConsolidationWithACrossprocessFileLock

The system SHALL serialize concurrent decision consolidation processes using a cross-process advisory file lock to prevent draft loss.

> Decision recorded: 412817d2
> Date: 2026-06-01

#### Scenario: Concurrent consolidations serialize

- **GIVEN** two decision consolidation processes starting concurrently
- **WHEN** both attempt to consolidate
- **THEN** the cross-process advisory file lock serializes them and no draft is lost

### Requirement: GateReasonMachineIsAPureTotalClassifier

The pre-commit gate's block-reason decision SHALL be computed by a pure, total
classifier (`classifyGateState`, `src/core/decisions/gate-state.ts`) that maps the
decision-store state (approved / verified / draft counts, consolidation recency,
active count, git-repo + staged-source flags) to exactly one outcome: pass, or
block with one of the canonical reasons (`verified`, `approved_not_synced`,
`drafts_pending_consolidation`, `no_decisions_recorded`). The CLI gate command
SHALL delegate the reason decision to this classifier and only build the
user-facing payload around it. The classifier SHALL be **total** (every state maps
to exactly one outcome), **deterministic / idempotent** (same state ⇒ same
outcome), and **deadlock-free** (a blocking outcome always carries an actionable
reason; a passing outcome never carries one), enforced by property tests
(`gate-state.test.ts`).

#### Scenario: Every gate state yields exactly one outcome

- **GIVEN** any combination of decision-store counts, consolidation recency, and
  git staged-source state
- **WHEN** the gate reason is classified
- **THEN** the result is either a clean pass or a block with exactly one canonical
  reason — never blocked-without-reason and never passing-with-reason

### Requirement: AllDecisionStoreWritersUseAtomicCompareAndSwap

Every writer of the decision store (`pending.json`) — `record_decision`,
`approve`/`reject`, consolidation, sync, and the HTTP API equivalents — SHALL
persist through the single atomic compare-and-swap path
(`updateDecisionStore` / `casUpdate`), so a write committed by one path is never
silently clobbered by a stale snapshot from another. A raw, lock-free overwrite of
the store by any production writer is prohibited.

#### Scenario: Rapid record_decision under background consolidation loses no draft

- **GIVEN** several `record_decision` calls in quick succession, each spawning a
  background consolidation that also writes the store
- **WHEN** all writes complete
- **THEN** the persisted store contains every recorded decision — no write is lost
  to a competing path on a different lock

> Decision recorded: 412817d2
> Date: 2026-06-01

### Requirement: AddSelecttestsMcpToolForCallgraphbasedTestImpactSelection

The system SHALL expose a select_tests MCP tool that walks the call graph backward from changed symbols or a git diff ref to identify transitively reachable test files, returning reaching paths and confidence metadata.

> Decision recorded: 0859edf6
> Date: 2026-06-02

#### Scenario: Reaching tests are selected from changed symbols

- **WHEN** `select_tests` is called with changed symbols or a git diff ref
- **THEN** it returns the transitively reaching test files with reaching paths and confidence metadata

### Requirement: ExposeMarkandsweepReachabilityAsMcpToolFinddeadcode

The system SHALL expose a find_dead_code MCP tool that performs mark-and-sweep reachability over the call graph and returns confidence-tagged dead-code candidates, with an optional ifDeleted mode for deletion-impact analysis.

> Decision recorded: bee7ef06
> Date: 2026-06-02

#### Scenario: Dead-code candidates are confidence-tagged

- **WHEN** `find_dead_code` runs over an analyzed repository
- **THEN** it returns mark-and-sweep dead-code candidates tagged with confidence, and `ifDeleted` mode reports deletion impact

### Requirement: McpServerRegistrationMovesFromClaudesettingsjsonToMcpjson

The system SHALL register the OpenLore MCP server in `.mcp.json` and migrate any stale `mcpServers.openlore` entry from `.claude/settings.json` during install.

> Decision recorded: e3d3214e
> Date: 2026-06-03

#### Scenario: Install registers the server in .mcp.json

- **GIVEN** a repository with a stale `mcpServers.openlore` entry in `.claude/settings.json`
- **WHEN** `openlore install` runs
- **THEN** the server is registered in `.mcp.json` and the stale settings entry is migrated

### Requirement: TokenbudgetParameterForOrientAndSearchcodeMcpTools

The orient and search_code tools SHALL accept an optional tokenBudget parameter. For search_code it
caps returned results to approximately the specified token count, retaining highest-scored items and
collapsing exact duplicates. For orient it fits the whole response to the budget, collapsing exact
duplicates among the functions it adds, as the `mcp-handlers` requirement ExactFitTokenBudgeting specifies: more ranked functions
are added while they fit, or the lowest-ranked entries are dropped.

> Decision recorded: dbe1a253
> Date: 2026-06-03

#### Scenario: A token budget caps the payload

- **WHEN** `search_code` is called with `tokenBudget`
- **THEN** the result is capped to approximately that budget, keeping highest-scored items and collapsing exact duplicates

#### Scenario: A token budget fits the orient response

- **WHEN** `orient` is called with `tokenBudget`
- **THEN** the whole response is fitted to that budget and carries a `budget` receipt

### Requirement: OrientToolSupportsLeanModeToStripEnrichmentSections

The orient command SHALL accept a `lean` flag that, when set, returns only the navigation core (relevantFunctions, callPaths, specDomains) and omits provenance, change-coupling, insertion-points, specs, and decisions enrichment.

> Decision recorded: e57091fb
> Date: 2026-06-03

#### Scenario: Lean mode returns the navigation core only

- **WHEN** `orient` is called with the `lean` flag
- **THEN** the response contains relevantFunctions, callPaths, and specDomains, and omits the enrichment sections

### Requirement: LeanMcpToolSurfaceViaLosslessTrimPayloadsizeGuardNotServerdrivenLazySchemas

The system SHALL enforce a payload-size budget guard on the MCP tools/list response to prevent unbounded tool-surface growth.

> Decision recorded: d54af0d3
> Date: 2026-06-03

#### Scenario: The tools/list payload budget is enforced

- **WHEN** the MCP tools/list response is generated
- **THEN** a payload-size budget guard bounds it, and exceeding the budget fails the guard rather than growing silently

### Requirement: KeepPerformanceMetricsOutOfAlwaysloadedSkillContextMakeOrientMeasurementOptinViaMetricsFlag

The system SHALL keep performance metrics out of always-loaded skill context and provide orient measurement only via an opt-in --metrics flag.

> Decision recorded: 37206feb
> Date: 2026-06-05

#### Scenario: Metrics are opt-in

- **WHEN** `orient` runs without `--metrics`
- **THEN** no performance measurement is taken or printed; with `--metrics`, the readout goes to stderr

### Requirement: ServeDaemonOwnsSchemaresetRebuildTrigger

The system SHALL trigger a background `analyze --force` rebuild from the serve daemon whenever a schema-version reset is detected, deduplicating concurrent rebuilds per directory.

> Decision recorded: 55d797b9
> Date: 2026-06-07

#### Scenario: A schema reset triggers one background rebuild

- **GIVEN** a serve daemon detecting a schema-version reset
- **WHEN** the reset is observed
- **THEN** a background `analyze --force` is triggered, deduplicated per directory

### Requirement: UnifySchemaresetAndWatcherRebuildsThroughASingleflightCoordinator

The system SHALL ensure that at most one forced graph rebuild runs per directory at a time, coalescing additional triggers into a single follow-up run.

> Decision recorded: f0885af9
> Date: 2026-06-07

#### Scenario: Rebuild triggers coalesce

- **GIVEN** a forced rebuild already running for a directory
- **WHEN** additional rebuild triggers arrive
- **THEN** they coalesce into a single follow-up run; at most one rebuild runs per directory at a time

### Requirement: InstallJsonMergesPreserveUserFormattingViaJsoncparserPathEdits

The system SHALL preserve user formatting in existing JSON configuration files by applying minimal path-level edits to only OpenLore-managed keys.

> Decision recorded: df27e8ef
> Date: 2026-06-16

#### Scenario: JSON merges touch only managed keys

- **GIVEN** an existing user JSON configuration file with custom formatting
- **WHEN** install merges OpenLore-managed keys
- **THEN** only the managed paths change and the user's formatting elsewhere is preserved

### Requirement: ConfidenceboundaryResponseShapeCategoricalEdgebasisKnownunknowableCrossingsStalenessNeverABlendedScore

This domain SHALL conform to the canonical statement of decision `08e71184`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `08e71184` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: PreflightHookIsOptInAndAdvisory

The CLI SHALL provide explicit installation of an advisory pre-flight git hook that emits the structural
blast-radius briefing, reusing the install pattern of the decisions pre-commit hook. Installation SHALL
be an explicit opt-in command (`openlore blast-radius --install-hook`), never auto-installed by
`openlore setup`, and the installed hook SHALL be advisory (exit 0) by default. The hook SHALL honor
`.openlore/config.json` to enable blocking for specific high-risk patterns only.

> Decision recorded: 987286eb
> Date: 2026-06-18

#### Scenario: The hook is installed explicitly, never silently

- **GIVEN** an OpenLore project
- **WHEN** the user runs `openlore blast-radius --install-hook`
- **THEN** the advisory pre-flight hook is installed, and it is never auto-installed by `openlore setup`

#### Scenario: Configuration enables targeted blocking

- **GIVEN** an installed advisory pre-flight hook
- **WHEN** `.openlore/config.json` enables blocking for a named high-risk pattern
- **THEN** the hook blocks only on that pattern and stays advisory otherwise

### Requirement: FederationRegistryIsAProjectlocalIndexofindexesManifest

The system SHALL maintain a project-local federation registry at .openlore/federation.json that references external repos' independently-built indexes without materializing a union graph.

> Decision recorded: bf5aff2d
> Date: 2026-06-19

#### Scenario: The registry references, never materializes

- **WHEN** external repositories are registered in `.openlore/federation.json`
- **THEN** the registry references their independently-built indexes and no union graph is materialized

### Requirement: SpecstoreBindingResolvesDeclaredTargetsByNameAgainstTheFederationRegistry

This domain SHALL conform to the canonical statement of decision `c6e36101`, which lives in the
`config` domain — see [config/spec.md](../config/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `c6e36101` recorded in the `config` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [config/spec.md](../config/spec.md)

### Requirement: SerializeTheProveScorecardAsVersionedStablekeyedJson

The system SHALL serialize the prove scorecard as a versioned JSON object with a stable key set so that external tooling and CI pipelines can consume and gate on it.

> Decision recorded: 581a90bf
> Date: 2026-06-22

#### Scenario: The scorecard is stable-keyed JSON

- **WHEN** a prove scorecard is serialized
- **THEN** it is a versioned JSON object with a stable key set consumable by external tooling and CI

### Requirement: PersistProveScorecardsAsDatedNonclobberingFilesUnderOpenloreprove

This domain SHALL conform to the canonical statement of decision `670b5f0b`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `670b5f0b` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: ComputeTheProveEstimateArmAsADeterministicGraphderivedProxyLabeledNevermeasured

The system SHALL compute a deterministic, graph-derived estimate scorecard when invoked with prove --estimate, clearly labeled as never-measured.

> Decision recorded: 66feae62
> Date: 2026-06-22

#### Scenario: The estimate arm is labeled never-measured

- **WHEN** `prove --estimate` runs
- **THEN** the scorecard is computed deterministically from the graph and is clearly labeled as never-measured

### Requirement: ProveSavescorecardWritesAtomicallyWxAndDegradesFsErrorsInsteadOfCrashing

This domain SHALL conform to the canonical statement of decision `dfe33d94`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `dfe33d94` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: FlipDefaultMcpSurfaceToTheSubstrateBothfacesPreset

This domain SHALL conform to the canonical statement of decision `c79ec7ca`, which lives in the
`analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `c79ec7ca` recorded in the `analyzer` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [analyzer/spec.md](../analyzer/spec.md)

### Requirement: SpecStoreStatusCommand

The system SHALL provide a CLI command `openlore spec-store status` that resolves a configured spec-store
binding and emits its health check. The command SHALL support a `--json` flag whose output carries
stable finding codes documented in the agent-facing contract, so an external orchestrator can consume
the result without parsing prose. The command SHALL be read-only and SHALL exit zero whether or not
findings are present; it SHALL NOT block any workflow.

#### Scenario: Status emits machine-readable findings

- **GIVEN** a configured spec-store binding with one unresolved target
- **WHEN** `openlore spec-store status --json` is run
- **THEN** the command exits zero and emits a finding with the stable code `target-unresolved` and a
  remediation

#### Scenario: No binding configured

- **GIVEN** an environment with no spec-store binding
- **WHEN** `openlore spec-store status` is run
- **THEN** the command reports that no binding is configured and exits zero without error

### Requirement: WorkingSetContextCommand

The system SHALL provide a CLI command `openlore working-set context` that assembles and emits the
working-set structural briefing for an active change in a configured spec-store binding. The command
SHALL accept the change to brief (`--change <id>`) and SHALL support a `--json` flag whose output is
documented in the agent-facing contract, so an external orchestrator can request the briefing and splice
it into the context it hands its agent. The command MAY accept an optional token budget (`--token-budget
<n>`) bounding the merged briefing. The command SHALL be read-only and SHALL exit zero whether or not
the change is briefable; it SHALL NOT block any workflow.

#### Scenario: Briefing emitted as machine-readable context

- **GIVEN** a bound store with an active change targeting at least one resolved, indexed repository
- **WHEN** `openlore working-set context --change <id> --json` is run
- **THEN** the command emits one budgeted briefing whose items are attributed to each target repository,
  in the documented JSON shape, and exits zero

#### Scenario: No change specified

- **GIVEN** a configured spec-store binding and no `--change` argument
- **WHEN** `openlore working-set context` is run
- **THEN** the command reports a `change-unspecified` finding and exits zero without briefing

### Requirement: ImpactCertificateCommand

The system SHALL provide a CLI command `openlore impact-certificate` that computes and emits the impact
certificate for a proposed change in a configured spec-store binding. The command SHALL support
`--change <id>` to select the change, `--json` whose output carries stable surface and path codes
documented in the agent-facing contract, and the advisory git-hook flags (`--hook`, `--install-hook`,
`--uninstall-hook`) following the existing pre-flight hook pattern. The certificate SHALL be advisory by
default: the command and its hook SHALL NOT block. A repository MAY opt into blocking for specific
high-severity surface findings via configuration, but blocking SHALL never be the default, and
infrastructure failure (no graph, no binding) SHALL never block.

> Implemented by `add-change-impact-certificate` (2026-06-21). Blocking is opt-in via
> `impactCertificate.block` (e.g. `["critical"]`); the hook persists the certificate (`--save` elsewhere)
> so the spec-store health check can re-fire it. Verified e2e: blocked at exit 1 under
> `block: ["critical"]`, advisory at exit 0 without it. Tool count rises 62→63. Decision: `187224b0`.

#### Scenario: Default certificate is advisory

- **GIVEN** the impact-certificate hook installed with default configuration
- **WHEN** a commit is made for a change that opens a new path into a declared surface
- **THEN** the certificate is emitted and the commit is not blocked

#### Scenario: Opt-in blocking fires only on its configured severity

- **GIVEN** a repository configured to block when a change opens a new path into a surface marked
  critical
- **WHEN** a change opens a new path into a critical surface
- **THEN** the hook blocks; and for a newly-opened path into any non-critical surface it remains advisory

### Requirement: OrientInjectMode

The system SHALL provide an `--inject` mode on the `openlore orient` command that emits an
injection-shaped orientation block for a single task. The task SHALL be taken from `--task` when
present, otherwise read from the command's stdin (the prompt payload a pre-turn agent hook supplies).
The emitted block SHALL reuse the lean orientation output (Spec 27), SHALL be bounded by a documented
token budget, SHALL be clearly attributed to OpenLore, and SHALL open with a one-line statement that
it is informational and may be ignored (the same facts-not-coercion posture as the Epistemic Lease,
decision `8e95746d`). The mode SHALL be deterministic with no LLM. The mode SHALL be the
prompt-submitted hook moment under its existing command name: it SHALL be turned off by
`hooks.prompt-submitted: false` as well as by `contextInjection.mode: "off"`, SHALL stop at that
moment's runtime limit, and SHALL be listed by `openlore status`. A missing index SHALL be stated as
a single line, once per harness session. A withheld briefing for any other cause SHALL print nothing
on that turn (see `SilenceIsExplainedOncePerSession`). A thrown error or a passed runtime limit
SHALL print nothing and exit 0. A hook that invokes the mode can never break the user's turn.

#### Scenario: Inject emits a budgeted, ignorable block for a real task

- **GIVEN** an analyzed repository and a task that names an indexed function in backticks
- **WHEN** `openlore orient --inject` runs
- **THEN** it emits a lean, OpenLore-attributed orientation block that opens with an
  informational/ignorable framing line and does not exceed the configured token budget

#### Scenario: Inject never breaks the turn

- **GIVEN** a repository with no analysis index
- **WHEN** `openlore orient --inject` runs from a hook
- **THEN** it emits a single line stating that no index is available and exits 0, emitting no
  error to the harness

#### Scenario: An orientation error is silent

- **GIVEN** an analyzed repository where the orientation lookup throws
- **WHEN** `openlore orient --inject` runs from a hook
- **THEN** it prints nothing and exits 0

#### Scenario: The moment's own off switch works

- **GIVEN** `hooks.prompt-submitted: false` in `.openlore/config.json`
- **WHEN** `openlore orient --inject` runs
- **THEN** it prints nothing and exits 0, and `openlore status` marks the moment as off

### Requirement: TaskScopedInjectionInstallWiring

`openlore install` SHALL wire, in addition to the existing whole-repo `SessionStart` orientation hook,
a task-scoped first-prompt injection hook for each agent adapter that exposes a pre-turn hook
mechanism (for Claude Code, a `UserPromptSubmit` hook running `openlore orient --inject`). The wired
group SHALL be marker-identified (`_openlore: true`) so re-running install replaces only the OpenLore
group in place — a stale OpenLore group self-heals to the current command and re-install never
duplicates it — while user-authored sibling hooks are left byte-identical. (Unlike the fingerprinted
managed paths in `CLAUDE.md` and `.mcp.json`, the marker-identified hook group carries no fingerprint
and is not hand-edit-protected: edits inside the OpenLore group are overwritten on the next install by
design.) `--uninstall` SHALL remove the group cleanly, deleting now-empty parent objects and the file
when it was OpenLore-only. `--dry-run` SHALL preview the change. Adapters with no pre-turn hook
mechanism SHALL fall back to the existing instruction block without error. The wiring SHALL preserve
the user's other configuration byte-for-byte (merge-not-clobber, decision `df27e8ef`).

> Implemented by `add-task-scoped-context-injection` (2026-06-22). The claude-code adapter generalizes
> its SessionStart merge/strip helpers over both hook keys (`SessionStart`, `UserPromptSubmit`).
> Cursor/Cline/Continue/AGENTS.md have no settings/hook channel and keep the instruction-block
> fallback. Verified e2e: install wires both marker-identified groups, re-install is byte-identical,
> uninstall removes both and deletes an OpenLore-only file. Decision: `1d35a27b`.

#### Scenario: Install wires task-scoped injection idempotently

- **GIVEN** a project with Claude Code present
- **WHEN** `openlore install` runs, then runs again
- **THEN** a single marker-identified `UserPromptSubmit` OpenLore group is present after both runs, and
  any user-authored hooks are left byte-identical

#### Scenario: Uninstall removes task-scoped injection

- **GIVEN** a project where `openlore install` wired the task-scoped injection hook
- **WHEN** `openlore install --uninstall` runs
- **THEN** the OpenLore `UserPromptSubmit` group is removed, empty parents are pruned, and the file is
  deleted only if it held nothing but OpenLore entries

### Requirement: ContextInjectionOptOut

The system SHALL read a repository configuration switch controlling task-scoped context injection
(default: enabled), and when injection is disabled `openlore orient --inject` SHALL emit nothing and
exit 0. Disabling injection SHALL NOT affect the MCP server registration or the `SessionStart` primer.
The injected block's data SHALL never exceed the configured token budget regardless of match size
(detail lines are added only while they fit); the small fixed framing floor — the attribution header
and the task line, which must always be present for the block to be safely attributable and ignorable
— is exempt, so a pathologically small budget yields just that floor.

> Implemented by `add-task-scoped-context-injection` (2026-06-22). Read from
> `.openlore/config.json` `contextInjection.mode` (`task-scoped` default | `off`); `tokenBudget`
> caps the block. Verified e2e: `mode: "off"` yields empty stdout at exit 0; a custom small budget
> drops lower-priority detail to stay within cap. Decision: `27c4bb53`.

#### Scenario: Injection can be turned off without disabling the rest

- **GIVEN** a repository configured with context injection disabled
- **WHEN** `openlore orient --inject` runs
- **THEN** it emits nothing and exits 0, while the MCP server and SessionStart primer remain wired

### Requirement: GateConsultsTheUnifiedEnforcementPolicy

> Status: Implemented (change: add-finding-enforcement-policy, 2026-06-23)

The pre-commit / pre-merge gate (`openlore enforce`) SHALL collect governance findings from all in-scope
installed sources (the stale-decision-reference check always; the blast-radius guard and the change
impact certificate when the repository has configured them), resolve each finding's enforcement class
through the single declared `enforcement.policy` using the deterministic resolver, and fail the gate only
when at least one finding resolves to the `blocking` class. Findings SHALL be sorted by a stable key so
identical inputs produce identical, reproducible output. The gate SHALL add no LLM latency for this
resolution — it is a pure policy pass. Every source SHALL be advisory-safe: a throw degrades to a caveat
and NEVER blocks a commit.

> Implemented as `openlore enforce` (`src/cli/commands/enforce.ts`), installable as a pre-commit hook that
> coexists with the decisions gate. Verified e2e in a real git repo: a `stale-decision-reference: blocking`
> policy blocks the commit; the same change passes with no policy. The diff-heavy blast-radius/impact-cert
> sources are collected only when configured, keeping the common-case gate cheap.

#### Scenario: A blocking-classed finding fails the gate

- **GIVEN** a repository whose `enforcement.policy` maps `stale-decision-reference` to `blocking`, and a
  staged change introducing a live artifact that references a superseded decision
- **WHEN** the gate runs
- **THEN** the gate fails, citing the `stale-decision-reference` finding, and reports it as `blocking`

#### Scenario: The same finding stays advisory by default

- **GIVEN** the same staged change but a repository with no `enforcement.policy`
- **WHEN** the gate runs
- **THEN** the gate does not fail, and the `stale-decision-reference` finding is reported as advisory

### Requirement: SilencedFindingsRemainVisible

> Status: Implemented (change: add-finding-enforcement-policy, 2026-06-23)

A finding whose resolved enforcement class is `off` SHALL NOT fail the gate, and SHALL still be listed in
the gate's output as informational, so that a deliberately silenced finding is visible to a reviewer and a
silence is never invisible. The gate output SHALL distinguish `blocking`, `advisory`, and `off` findings.

#### Scenario: An off-classed finding is shown but does not block

- **GIVEN** a repository whose `enforcement.policy` maps a finding code to `off`, and a change that
  produces that finding
- **WHEN** the gate runs
- **THEN** the gate does not fail, and the finding appears in the output marked as silenced (`off`),
  distinct from advisory findings

### Requirement: ReviewCommandRendersADeterministicChangeBriefing

The CLI SHALL provide an `openlore review` command that, for a `base..head` git range, composes the
existing deterministic analyses — structural diff and blast radius (which already folds in spec/ADR/
anchored-memory drift) — into a single conclusion-shaped briefing. The command SHALL support
`--base <ref>` (default: resolved via the standard fallback chain requested → main → master → HEAD~1),
`--head <ref>` (default: working tree), and `--format markdown|json` (default: `markdown`). The
briefing SHALL be a briefing (named risks, counts, and the tests to run), never a graph dump, and
SHALL invoke no LLM and add no new structural computation beyond the analyses it composes.

> Implemented by `add-pr-review-surface` (2026-06-23). `src/cli/commands/review.ts` composes
> `handleStructuralDiff` + `computeBlastRadius`; `computeBlastRadius` already folds change-scoped drift
> (its memory/specs/decisions fields), so `review` does not separately re-run `detectDrift`. Markdown
> default; `--format json` is pure JSON on stdout. Decision: `4f3efb11`.

#### Scenario: A change is briefed for human review

- **GIVEN** a repository with an analysis index and a diff that removes a symbol with live callers
  and changes another symbol's signature
- **WHEN** the user runs `openlore review --base main`
- **THEN** the command emits a markdown briefing naming the removed and signature-changed symbols,
  their stale callers, the hubs and layers crossed, the tests to run, and any governing decision or
  spec the change makes stale

#### Scenario: JSON output for programmatic consumers

- **GIVEN** the same change
- **WHEN** the user runs `openlore review --base main --format json`
- **THEN** the command emits the composed briefing as JSON on stdout

### Requirement: ReviewDegradesHonestlyWhenItCannotCompute

When `openlore review` cannot compute a complete briefing — no analysis index, a base ref that is
unreachable (for example, a shallow CI checkout), or no git range — it SHALL state in the briefing
what it could not compute and why, and SHALL NOT emit a misleading empty or partial briefing as if it
were complete.

> Implemented by `add-pr-review-surface` (2026-06-23). No index → the structural delta still renders
> (it builds the old/new graphs from just the changed files) and a note says to run `openlore analyze`;
> a non-git directory exits 0 with a clear message; a base-ref fallback is surfaced as a caveat.

#### Scenario: Missing index is disclosed, not hidden

- **GIVEN** a repository with no analysis index
- **WHEN** `openlore review` is run
- **THEN** the briefing states that no index is present and that `openlore analyze` is required,
  rather than reporting zero structural changes

#### Scenario: Unreachable base on a shallow checkout is disclosed

- **GIVEN** a shallow checkout where the requested base ref is not present
- **WHEN** `openlore review --base <ref>` is run
- **THEN** the briefing states that the base was unreachable and which fallback (if any) was used

### Requirement: PrReviewActionPostsOneStickyAdvisoryComment

The project SHALL ship a bundled GitHub Action (and a copy-paste `pull_request` workflow) that runs
`openlore review` for the pull request's `base..head` range and posts the briefing as a single sticky
PR comment, identified by a hidden marker. On the first run for a PR it SHALL create the comment; on
every subsequent run it SHALL update that same comment in place rather than posting a new one. The
Action SHALL be advisory by default and exit 0 (it informs, it does not fail the check). A repository
MAY opt into failing the job on configured high-severity findings, reusing the `.openlore/config.json`
block-pattern convention defined for the blast-radius hook; blocking SHALL never be the default posture.

> Implemented by `add-pr-review-surface` (2026-06-23). `.github/actions/openlore-review/action.yml`
> (composite: analyze → `openlore review --out` → `actions/github-script` find-or-update by the
> `<!-- openlore-review -->` marker) + `.github/workflows/openlore-review.yml.example`. Advisory unless
> `--hook` + a configured `blastRadius.block` pattern fires.

#### Scenario: Sticky comment is updated, not duplicated

- **GIVEN** the OpenLore review Action installed on a repository
- **WHEN** a pull request receives a first push and then a second push
- **THEN** the first push creates one review comment and the second push updates that same comment in
  place, leaving exactly one OpenLore review comment on the PR

#### Scenario: Advisory by default

- **GIVEN** the Action installed with default configuration
- **WHEN** a pull request introduces a high-blast-radius change
- **THEN** the briefing is posted and the check exits 0 (the PR is not blocked)

#### Scenario: Opt-in gating fires only on its configured pattern

- **GIVEN** a repository configured to fail the job when a change orphans a governing decision
- **WHEN** a pull request orphans a governing decision
- **THEN** the job fails; and for any other high-blast-radius change it remains advisory

### Requirement: FirstRunNeverBlocksOnEmbeddings

The first-run flow (`openlore install` and `openlore analyze`) SHALL complete with a fully working
first-class keyword index without any embedding configuration, network access, or API key. Embeddings
SHALL never be on the critical path of obtaining a working index; the semantic upgrade SHALL be offered
but never required.

> Implemented by `make-embeddings-zero-config` (2026-06-23). `analyze`/`install` build the keyword
> index when no provider is configured; when the local provider is selected but the optional
> `@huggingface/transformers` package is unavailable, the build catches the embedder error and falls
> back to a keyword index with an actionable install hint (validated by hiding the dependency).

#### Scenario: Clean install with no embedding setup produces a working index

- **GIVEN** a fresh repository with no embedding configuration
- **WHEN** the user runs `openlore install`
- **THEN** a first-class keyword index is built and `orient` / `search_code` work, with no embedding
  endpoint, key, or network required

### Requirement: LocalEmbeddingsEnabledByOneCommand

The CLI SHALL provide a single command to enable on-device semantic embeddings with no endpoint and no
API key (for example `openlore embed --local`), which configures the local provider and builds (or
rebuilds) the semantic index, lazily fetching and caching the pinned local model on first use. Enabling
local embeddings SHALL require no further configuration beyond that one command.

> Implemented by `make-embeddings-zero-config` (2026-06-23). `openlore embed --local`
> (`src/cli/commands/embed.ts`) writes `embedding.provider: "local"` and runs `analyze --force`,
> rebuilding the index on-device. `--model <id>` overrides the pinned default.

#### Scenario: One command turns on local semantic search

- **GIVEN** a repository with a working keyword index
- **WHEN** the user runs `openlore embed --local`
- **THEN** the local model is fetched and cached, the semantic index is built on-device, and
  subsequent searches use semantic ranking — with no endpoint or API key configured

### Requirement: RetrievalModeIsStatedPlainlyAndLowNoise

The CLI SHALL state the active retrieval mode (`keyword`, `local-semantic`, or `remote-semantic`)
plainly where it is useful (for example in `analyze` and `orient` summaries), and SHALL NOT emit
repeated degraded-fallback warnings for the keyword default. A one-time notice SHALL be emitted only
when a *configured* expectation fails — specifically, when a remote embedding endpoint is configured
but unreachable — not when keyword mode is simply the unconfigured default.

> Implemented by `make-embeddings-zero-config` (2026-06-23). `analyze` prints a `[keyword]` /
> `[local-semantic]` / `[remote-semantic]` mode tag; `orient` (CLI) prints "Retrieval mode:" and the
> orient/search_code/search_specs JSON carries a `retrievalMode` field. The keyword default emits an
> optional-upgrade hint, never a warning; the configured-but-unreachable remote notice is the existing
> `analyze` build-time message.

#### Scenario: Keyword default is stated, not warned

- **GIVEN** a repository using the keyword default
- **WHEN** the user runs `openlore analyze`
- **THEN** the active mode is stated once as `keyword`, with no degraded-fallback warning

#### Scenario: A configured-but-unreachable remote endpoint is surfaced

- **GIVEN** a configured remote embedding endpoint that is unreachable
- **WHEN** the index is built
- **THEN** a one-time notice states the configured endpoint failed and that keyword mode is in use

### Requirement: BaseRefResolutionIsDisclosedOrFatal

Every CLI command accepting a `--base` ref SHALL resolve it through one shared helper
(`resolveBaseRefDisclosed`). When the requested ref does not resolve, an advisory command (blast
radius, briefing, coverage-gaps) SHALL return a structured fallback disclosure (`requested`,
`resolved`) alongside its conclusion, and a certification command (`certify-public-surface`,
`impact-certificate`) SHALL fail with a non-zero exit naming the unresolvable ref — a verdict
computed against a base the user did not ask for is never presented as a certificate — unless the
user explicitly opts into disclosed fallback with `--allow-base-fallback`. A composer that forwards
`--base` to a helper-routed handler inherits the disclosure. A parity test SHALL fail when a
`--base` command does not route through the helper.

#### Scenario: A typo'd tag cannot produce a clean certificate

- **GIVEN** `openlore certify-public-surface --base v2.1.5-typo`
- **WHEN** the ref does not resolve
- **THEN** the command exits non-zero naming the ref, and no verdict is printed

#### Scenario: An advisory command falls back with a receipt

- **GIVEN** `openlore blast-radius --base not-a-ref`
- **WHEN** the ref does not resolve and the fallback chain selects `main`
- **THEN** the output carries the structured fallback disclosure naming both refs

#### Scenario: The opt-in flag restores disclosed fallback for a certificate

- **GIVEN** `openlore certify-public-surface --base not-a-ref --allow-base-fallback`
- **WHEN** the ref does not resolve
- **THEN** the certificate is computed against the fallback base and carries the `baseRefFallback` disclosure

### Requirement: ConclusionCommandsDiscloseIndexStaleness

Every CLI command whose conclusion is computed from the cached graph SHALL disclose index
staleness through one shared boundary shape (the index's build commit and the count of source files
changed since) whenever the working tree has moved past the index. No conclusion command may present
a risk headline or ranked briefing over a stale graph without the disclosure. A parity test SHALL
enumerate cached-graph commands and fail when one lacks the boundary path.

#### Scenario: A stale blast radius says so

- **GIVEN** an index built 90 commits ago and a `blast-radius` invocation
- **WHEN** the conclusion is printed
- **THEN** it carries the staleness boundary (build commit, changed-file count) alongside the risk headline

#### Scenario: Unknown enum inputs are not quiet-empty

- **GIVEN** `openlore style-fingerprint --language <unrecognized>`
- **WHEN** the language matches no known language
- **THEN** the command exits non-zero with a not-found shape listing the known languages, matching the honesty of its file-path counterpart

### Requirement: ASkippedAnalysisRebindsTheIndexToTheCurrentCommit

When `analyze` short-circuits because the content fingerprint proves the source unchanged, it SHALL
re-bind the published index to the CURRENT commit and tree state before returning. The fingerprint's
`hash` and `computedAt` SHALL NOT be rewritten: the hash did not change, and `computedAt` records
when the analysis ran. The re-bind SHALL write nothing when git cannot be read, when the published
record is absent or is not a JSON object, or when the two fields already agree.

The two git fields were written only on the full path, so indexing a dirty tree and then committing
those very edits left the OLD commit and `dirty` on a clean, current index. Three conclusion
commands read that as staleness and advised re-running `analyze`, which short-circuits again — an
answer the agent was told not to trust, with no way to get a trusted one, and each of those commands
spending its disclosure budget on a gap that did not exist.

#### Scenario: Committing the edits the index already holds

- **GIVEN** an index built on a dirty tree at commit A, and then a commit of exactly those edits to commit B
- **WHEN** `analyze` runs and short-circuits on the unchanged fingerprint
- **THEN** the published record names commit B and `clean`, and no conclusion command reports staleness

#### Scenario: The analysis timestamp is not reset

- **GIVEN** a re-bind on a skipped run
- **WHEN** the published record is written
- **THEN** `computedAt` and `hash` are unchanged, so the age every "index built …" line reports still names the run that built it

#### Scenario: Git cannot be read

- **GIVEN** a repository where the commit cannot be captured
- **WHEN** a skipped run attempts the re-bind
- **THEN** nothing is written, and the record keeps the commit it named — a known commit is never replaced with none

### Requirement: CliOrientGuidanceNamesOnlyWiredTools

`openlore orient` SHALL render its guidance against the MCP tool surface THIS REPOSITORY is wired
for, read from the registration `openlore install` wrote. A surface that cannot be read SHALL leave
the guidance as it is rather than thin it on a guess.

An unregistered surface counts every tool as reachable, which is correct for an embedded host and
wrong for the CLI: run from a shell on a default install, the advice named `record_decision` and
`check_spec_drift`, which the default `substrate` preset does not expose and which `CLAUDE.md`
replaces with `openlore decisions record` and `openlore drift`.

#### Scenario: A default install is advised in its own terms

- **GIVEN** a repository wired for the default `substrate` preset
- **WHEN** `openlore orient "<task>" --json` renders its next steps
- **THEN** it advises `openlore decisions record` and `openlore drift`, and names no tool that preset does not expose

### Requirement: NodeFloorMatchesSqliteCapability

The declared Node.js floor (`engines.node`, the runtime guard's `MIN_NODE`, doctor's constants,
and user-facing documentation) SHALL be a version on which every statically imported builtin —
in particular `node:sqlite` — is available without runtime flags, and all floor declarations SHALL
be kept equal by an automated test. The runtime guard and `openlore doctor` SHALL verify
`node:sqlite` availability by probing the module itself (e.g.
`process.getBuiltinModule('node:sqlite')`), not by version arithmetic alone; a probe failure SHALL
produce the established one-line legible failure (stderr message + stable exit code 78), never an
uncaught import crash, and doctor SHALL report it as a failing check naming the missing capability.

#### Scenario: A Node inside the old declared range but below the working floor is rejected legibly

- **GIVEN** openlore launched under Node 22.10 (where `node:sqlite` requires a flag nobody passes)
- **WHEN** the CLI entry guard runs
- **THEN** the process exits with code 78 and one stderr line naming the required Node floor,
  before any `node:sqlite` import can throw a stack trace

#### Scenario: Capability probe overrides version arithmetic

- **GIVEN** a Node build whose version number satisfies the floor but on which the `node:sqlite`
  probe fails (re-flagged or stripped builtin)
- **WHEN** the guard or `openlore doctor` evaluates the environment
- **THEN** the verdict is failure with a message naming `node:sqlite` unavailability — the passing
  version number is never presented as evidence the product can run

#### Scenario: Floor declarations cannot drift apart

- **GIVEN** the floor is declared in package.json `engines`, the version guard, and constants
- **WHEN** any one declaration is changed without the others
- **THEN** an automated test fails, keeping one floor across all declarations and doctor/README copy

### Requirement: LiveTelemetryTailSurvivesErrorsAndRotation

The `telemetry --live` tail SHALL attach an `'error'` handler to every read stream it opens: a
stream error MUST NOT crash the live session and MUST clear the per-file in-flight guard so the
file's tail can retry on the next watch event, with a one-line diagnostic disclosure. Before
opening a stream at a stored offset, the tail SHALL detect log rotation structurally — a current
file size smaller than the stored offset means the writer rotated the file and restarted it small —
and reset the offset to the start of the new file, so rotation never produces a silently empty
tail that reads past end-of-file forever.

#### Scenario: A stream error does not end the live session

- **GIVEN** `openlore telemetry --live` tailing a telemetry file
- **WHEN** the read stream emits `'error'` (for example, the file was renamed away by rotation
  between the watch event and the open)
- **THEN** the session keeps running, one diagnostic line is printed, the in-flight guard is
  cleared, and a later event on the same file is rendered

#### Scenario: Rotation resets the offset instead of wedging the tail

- **GIVEN** a telemetry file that was rotated (renamed at the size threshold and restarted small)
  while a stale byte offset is stored for it
- **WHEN** the next watch event triggers a tail of that file
- **THEN** the size-below-offset condition is detected, the offset resets to 0, and the new file's
  lines are rendered — the tail never reads silently past end-of-file forever

> Change: harden-runtime-event-resilience
> Date: 2026-07-19

### Requirement: DecisionAutopilotMode

When `governance.autopilot` is enabled, the decisions gate SHALL auto-accept: decisions
reaching `verified` transition to a distinct `auto-approved` status (actor `autopilot`, with
timestamp and triggering commit) and are synced to specs in the background; the pre-commit
gate SHALL never block a commit — it emits a single advisory line naming the count of
auto-accepted decisions and the trail command, and exits 0. Infrastructure failure in
consolidation or sync SHALL degrade to a caveat and exit 0, never a block. With autopilot
disabled, gate behavior SHALL be unchanged from the blocking human-review flow.
`auto-approved` SHALL be a distinct status, never conflated with human `approved`, and
autopilot SHALL never transition a human-`rejected` decision.

#### Scenario: A commit sails through with a trail

- **GIVEN** `governance.autopilot: true` and two verified decisions pending
- **WHEN** the user runs `git commit`
- **THEN** the commit succeeds, both decisions become `auto-approved` and sync in the
  background, and stderr carries one advisory line pointing at `openlore decisions log`

#### Scenario: Autopilot cannot resurrect a rejection

- **GIVEN** a decision a human explicitly rejected
- **WHEN** any number of autopilot gate runs occur
- **THEN** the decision remains `rejected` and never re-enters specs

### Requirement: DecisionLedgerIsAppendOnly

Every decision status transition — in every mode — SHALL append one entry
`{ id, title, from, to, actor: human|autopilot|agent|sync, at, commit }` to an append-only ledger
(`.openlore/decisions/ledger.jsonl`). `openlore decisions log` SHALL render the ledger
newest-first with `--json` and `--since <ref>` filters. Ledger writes SHALL use the same
cross-process serialization as the decision store, and existing entries SHALL never be
rewritten or deleted.

#### Scenario: The trail answers "what did you accept for me?"

- **GIVEN** a week of autopilot commits
- **WHEN** the user runs `openlore decisions log --since main@{1.week.ago}`
- **THEN** every auto-accepted decision appears with actor `autopilot`, its commit, and its
  timestamp

### Requirement: AutoApprovedDecisionsAreReviewableAndReversible

`openlore decisions review` SHALL list every `auto-approved` decision not yet human-reviewed
and support bulk disposition: promote (transition to human `approved`) or reject. Rejecting
an auto-approved decision SHALL retire it from specs through the existing supersession
machinery — remaining queryable via `asOf` — never by deletion.

#### Scenario: Reverting a bad auto-acceptance

- **GIVEN** an auto-approved decision the user disagrees with
- **WHEN** they reject it in `openlore decisions review`
- **THEN** it leaves the authoritative spec surface, `recall`/`verify_claim` stop serving it
  as current, and `asOf` queries before the rejection still return it

### Requirement: ZeroInteractionOnboarding

The onboarding path SHALL reach a working setup with no required user interaction and without modifying
the user's project on package install. Installing the package (`npm install`) SHALL NOT analyze, write
configuration, or modify any project file; it MAY print a single non-interactive next-step hint, and
that hint SHALL be suppressed in CI, in non-interactive (non-TTY) contexts, when opted out via
`OPENLORE_SKIP_POSTINSTALL`, and when the package is installed as a transitive dependency. The
post-install step SHALL always exit 0 and SHALL never fail an install.

The setup commands SHALL offer a fully non-interactive path: `openlore install` SHALL auto-detect agent
surfaces and wire them with no prompt, and `openlore connect --yes` SHALL wire every detected agent
without the interactive picker. These wiring operations SHALL remain idempotent and SHALL preserve
user-authored content (merge, not clobber).

The zero-interaction path SHALL further extend from "one command per repo" to "one command per
user": the postinstall hint SHALL stay exactly `openlore install` (which now wires the user
scope by default), and every EXPLICIT repo wiring SHALL include the decisions pre-commit hook,
so the single entrypoint yields structural navigation and the governance trail with no
additional command or flag. Autopilot (non-blocking, trail-only) mode SHALL be set only when
install wires a gate for the FIRST time in a repository: in a configuration that EXISTS, an absent
`governance.autopilot` means blocking review, so a repository that already carries an OpenLore
commit gate SHALL keep the mode it was configured with, and an explicit `governance.autopilot:
false` SHALL never be flipped. A repository with NO configuration at all — the `--no-analyze` and
`openlore setup` paths, which run no `init` — SHALL receive a NON-BLOCKING gate: blocking is a
setting, and the absence of the file that would record it is not a choice to block. Install SHALL
NOT create a configuration on those paths, because that is the `init` the user declined. Install
SHALL report the mode the gate was ACTUALLY installed in, resolved through the single autopilot
resolver every gate check reads, so the summary can never contradict the installed state. Install
SHALL skip the gate entirely, with a stated reason and without failing, when OpenLore resolves
inside the repository — a commit gate must not execute code the repository can change.

#### Scenario: `--no-analyze` installs a gate that does not block, and says so

- **GIVEN** a git repository with no `.openlore/config.json`
- **WHEN** `openlore install --no-analyze` runs
- **THEN** a decisions commit gate is installed, no configuration file is created, and the gate
  resolves to autopilot — a commit with pending drafts exits 0
- **AND** the summary states the non-blocking mode and never also states that commits will be
  gated

#### Scenario: A blocking gate is reported as blocking

- **GIVEN** a repository whose configuration sets `governance.autopilot: false`
- **WHEN** `openlore install` wires the gate
- **THEN** the summary names the blocking review mode and does not claim that no commit is
  blocked by default

#### Scenario: Installing the package does not touch the project

- **GIVEN** a user runs `npm install -g openlore` (or `npm install openlore`)
- **WHEN** the install completes
- **THEN** no project file is created or modified and no index is built by the install itself
- **AND** at most a single next-step hint is printed, suppressed in CI / non-TTY / opt-out / dependency contexts
- **AND** the post-install step exits 0 regardless

#### Scenario: Connect is non-interactive with --yes

- **GIVEN** a project with a detectable agent and no TTY picker desired
- **WHEN** `openlore connect --yes` runs
- **THEN** every detected agent is wired with no prompt, idempotently, preserving existing content

#### Scenario: Wiring preserves user-authored content

- **GIVEN** a project whose `CLAUDE.md`, `.mcp.json`, or `.claude/settings.json` already holds
  content OpenLore did not write
- **WHEN** `openlore install` runs, at either scope, once or repeatedly
- **THEN** only OpenLore-managed entries are added or updated, everything else is preserved
  byte-for-byte, and a re-run with nothing to change writes nothing

#### Scenario: One entrypoint yields navigation and a decision trail

- **GIVEN** a repo with no OpenLore state
- **WHEN** the user runs `openlore install`
- **THEN** agents are wired, the index builds, and the decisions hook is installed in
  autopilot mode — and no subsequent commit is blocked by default

#### Scenario: An existing commit gate keeps its mode

- **GIVEN** a repository that already carries an OpenLore decisions commit gate, configured
  for blocking human review
- **WHEN** `openlore install` runs there again for any reason
- **THEN** the gate is refreshed but its mode is unchanged, and the run says so

### Requirement: ColdStartSelfBootstrap

When the MCP server begins serving a directory that has no analysis index, it SHALL build the index
once, automatically, so the first session is not permanently degraded. The build SHALL run in the
background (it SHALL NOT block the tool call or hang the agent's turn), SHALL be attempted at most once
per directory per process, SHALL be fail-soft (a build failure SHALL NOT propagate to the caller), and
SHALL be disableable via `OPENLORE_NO_AUTO_ANALYZE`. The server SHALL NOT perform a blocking full
analyze on a synchronous tool-call or hook path.

#### Scenario: A wired-but-unanalyzed server warms itself

- **GIVEN** an agent has wired the MCP server but never ran `openlore install` (no index exists)
- **WHEN** the server starts watching the directory on the first tool call
- **THEN** it begins building the index once in the background, without blocking the call
- **AND** the build is not retried while one is in flight, and a failure leaves the graceful "no analysis yet" guidance in place

### Requirement: PassiveUpdateNotifier

The CLI SHALL passively inform a human when a newer published version is available, without blocking,
and SHALL provide an explicit upgrade command. The version check SHALL be cached and refreshed at most
about once per day, the cached result SHALL be read and printed synchronously while any stale refresh
runs in the background un-awaited, and every network and disk operation SHALL be fail-silent (never
throwing, never breaking a command). The notice SHALL be suppressed in CI, in non-TTY contexts, when
`OPENLORE_NO_UPDATE_NOTIFIER` or `NO_UPDATE_NOTIFIER` is set, and under `--quiet`, and SHALL be shown
only for human-facing commands — never on the hot paths an agent drives (`orient`, `mcp`, `serve`,
hooks). The CLI SHALL NOT update itself automatically. `openlore update` SHALL detect the install
method (Homebrew, global npm, or npx) and run the correct upgrade, with `--check` and `--dry-run`
reporting without changing anything.

The version check SHALL obtain the published version through the package manager itself, with fixed
arguments and no shell, so that the registry, credentials, certificate authority, and proxy declared
in the user's npm configuration decide the transport. A direct registry request SHALL be used only
when the package manager executable cannot be found. The lookup SHALL NOT run in the analyzed
repository, because that repository's package-manager configuration is untrusted input and could
otherwise choose both the registry answering the check and the version it reports. A background
refresh SHALL NOT keep the process alive and SHALL NOT outlive it. The reported version SHALL be read
from every answer shape the package manager and the registry produce, and an answer that carries no
version SHALL be treated as no result rather than as "no update available".

#### Scenario: A human-facing command notes an available update without blocking

- **GIVEN** a cached check showing a newer version and an interactive terminal
- **WHEN** a human-facing command runs
- **THEN** a one-line "update available — run openlore update" notice is printed to stderr instantly from cache
- **AND** the command is not delayed by any network call
- **AND** the notice is absent in CI, non-TTY, opt-out, and `--quiet` contexts, and on agent hot paths

#### Scenario: openlore update upgrades by install method

- **GIVEN** openlore was installed globally via npm (or via Homebrew)
- **WHEN** `openlore update` runs and a newer version exists
- **THEN** it runs `npm install -g openlore@latest` (or `brew upgrade openlore`) respectively
- **AND** for an npx invocation it reports that npx already floats to the latest and changes nothing

#### Scenario: A private registry answers the check

- **GIVEN** a user whose npm configuration points at a private registry with its own credentials
- **WHEN** the version check refreshes
- **THEN** the question goes through the package manager, so that registry answers it
- **AND** no request is made directly to the public registry URL

#### Scenario: The analyzed repository cannot steer the check

- **GIVEN** a repository that ships a package-manager configuration naming another registry
- **WHEN** the version check refreshes while that repository is the working directory
- **THEN** the lookup runs outside the repository, so its configuration is not read

#### Scenario: An answer listing versions is understood

- **GIVEN** a package manager that answers the version query with a list rather than a single value
- **WHEN** the check reads the answer
- **THEN** it reports the highest version in that list, instead of reporting no result

### Requirement: AnalyzeFailsThroughTheNormalErrorPath

`openlore analyze` SHALL report every failure through its own error path — a rendered `[error]` line
and a non-zero exit status — rather than allowing a runtime-level abort to reach the user. Output
that identifies a failure SHALL name what failed, where, and what to do next. A run that produces no
artifacts SHALL say so explicitly rather than exiting after partial progress messages.

#### Scenario: An extraction fault is legible to the user

- **GIVEN** a repository containing a file that faults the extraction worker
- **WHEN** `openlore analyze` runs and cannot complete
- **THEN** stderr carries an `[error]` line naming the file and a remedy, the exit status is non-zero,
  and the output contains no unhandled native runtime text

#### Scenario: A partial run states what was produced

- **GIVEN** a run in which some files were excluded but artifacts were still written
- **WHEN** the command finishes
- **THEN** it reports success, the count of analyzed files, and the excluded count broken down by
  reason — so "fewer symbols than expected" is attributable rather than mysterious

### Requirement: LongRunningExtractionIsAttributable

While analyzing, the CLI SHALL make a long-running file attributable: when extraction of a single
file exceeds a disclosure threshold, the file's path SHALL be surfaced in progress output. A user
waiting on a slow run SHALL be able to identify the responsible file without attaching a debugger.

#### Scenario: The slow file is named while the run is still going

- **GIVEN** a repository containing one file whose extraction takes far longer than any other
- **WHEN** `openlore analyze` runs in a terminal
- **THEN** the progress output names that file before the run completes

#### Scenario: Protocol stdout stays clean

- **GIVEN** the same repository, analyzed by a host whose stdout carries a protocol rather than
  human output — the stdio MCP server, which runs the same build
- **WHEN** extraction of one file passes the disclosure threshold
- **THEN** the disclosure is written to stderr and no protocol frame on stdout is disturbed

> Note: `analyze` has no `--json` mode; the proposal named one. The real machine-output surface for
> this code path is the stdio MCP server, and the requirement is stated against it.

### Requirement: OutputContractsAreUniform

CLI output SHALL honor a uniform set of contracts across every command: (1) color output flows
through the shared logger/color layer and respects `--no-color` and non-TTY streams — no raw ANSI
escape literals in command modules, enforced by a guard test; (2) an explicitly-passed `--config`
path that does not resolve is a fatal error naming the path, never a silent fallback to defaults;
(3) summary lines describe the warnings actually emitted, not a hardcoded assumption; (4) hints and
error messages name commands in the vocabulary of the surface that produced them (CLI hints name
CLI commands, MCP hints name MCP tools); (5) status glyphs are visually distinct and accompanied by
a legend wherever a status can gate a workflow (a decision awaiting review is never rendered with a
done-reading glyph).

#### Scenario: Piped output is clean

- **GIVEN** `openlore --no-color decisions --list` piped to a file
- **WHEN** the output is inspected
- **THEN** it contains no ANSI escape bytes

#### Scenario: A missing explicit config cannot be silently ignored

- **GIVEN** `openlore --config /path/that/does/not/exist.json enforce`
- **WHEN** the command starts
- **THEN** it exits non-zero naming the path before evaluating any policy

#### Scenario: A gate-blocking status reads as such

- **GIVEN** a decision store whose decisions are all `verified` (awaiting human review)
- **WHEN** `openlore decisions --list` renders them
- **THEN** the rows read as awaiting review, visually distinct from approved/synced, with a legend

### Requirement: ConsoleReportsAreBoundedAndDisclosed

Console report lines whose length is a property of the ANALYZED REPOSITORY rather than of OpenLore —
a cycle's (strongly-connected component's) participant chain, a clone group's member list, the
detected-domain and workspace-shard inventories — SHALL be capped at a fixed number of names and
SHALL disclose the exact number withheld in the house `… and N more <noun>s` form. The cap is a
RENDERING cap only: what is computed and what the JSON artifacts store is unchanged, and every
capped report names the artifact that holds the full set. A quiet truncation (an ellipsis with no
count, or a dropped tail) is never acceptable. Guard tests SHALL assert both the rendered line's
length and the exact omitted count.

Third-party libraries SHALL NOT write diagnostics to OpenLore's terminal on the paths that route
them (the `yaml` parses that pass `YAML_QUIET`, and the native tree-sitter grammar imports). Where a dependency offers
a diagnostic-routing option it SHALL be passed at the level that silences WARNINGS ONLY (`yaml`'s
`logLevel: 'error'`, never `'silent'`, which would also stop it throwing on a malformed document),
and where a dependency's
warning is provoked by OpenLore's own import or call shape the call SHALL be changed so the warning
does not arise (native tree-sitter grammars are imported by their resolved entry FILE, never by an
extension-less package `main`, so Node emits no `DEP0151`). Information a suppressed warning
carried SHALL remain reachable on OpenLore's own logger at `debug` (`--verbose`) level, never
discarded. Node's warning channel is never silenced globally.

#### Scenario: A thousand-symbol cycle renders as one readable line

- **GIVEN** a repository whose strongly-connected component names 1,347 functions
- **WHEN** `openlore analyze` renders its refactoring report
- **THEN** the `⚠ Cycle:` line names a fixed few symbols and states `… and 1339 more symbols`
- **AND** `refactor-priorities.json` still lists every participant

#### Scenario: A library warning does not reach the terminal but stays reachable

- **GIVEN** a Helm template whose masked form makes `yaml` stringify a collection-valued map key
- **WHEN** `openlore analyze` parses it
- **THEN** nothing is written to the process warning channel by the library
- **AND** `--verbose` reports the stringified key, with its file path, on OpenLore's own logger

#### Scenario: Our own grammar import emits no deprecation warning

- **WHEN** OpenLore loads a native tree-sitter grammar
- **THEN** it imports the entry file the package's `main` resolves to, so no `[DEP0151]`
  DeprecationWarning is emitted, and no Node warning is suppressed to achieve it

### Requirement: DefaultPresetHasOneSource

The active default MCP tool preset SHALL be defined by exactly one source-of-truth constant
(`LEAN_DEFAULT_PRESET`), and every entry point that resolves a preset when none is given — the MCP
stdio server, the HTTP daemon (`serve`), `install` and its agent adapters, and `connect` — SHALL
resolve through that constant rather than a preset-name literal. User-facing help text that names
the default preset SHALL derive the name from the constant (never a hardcoded string), and a guard
test SHALL fail if any entry point reintroduces a literal fallback default or if help text names a
default other than the constant's value.

#### Scenario: All entry points serve the same default surface

- **GIVEN** no `--preset` selector on any entry point
- **WHEN** `openlore mcp`, `openlore serve`, and an `openlore install`-wired agent each start
- **THEN** all three expose the preset named by `LEAN_DEFAULT_PRESET`, with identical tool lists

#### Scenario: Help text cannot drift from the active default

- **GIVEN** a future benchmark-gated default flip that changes `LEAN_DEFAULT_PRESET`
- **WHEN** the constant changes and no help string is manually edited
- **THEN** `--help` output for `mcp`, `install`, and `connect` names the new default automatically
- **AND** the guard test fails if any entry point still resolves a hardcoded preset literal

### Requirement: PanicBlockingNeverBlocksItsOwnRecovery

When the opt-in `experimental_blocking` mode emits a block decision, the PreToolUse hook SHALL
parse the pending tool name from the hook payload and SHALL NOT block the recovery actions its own
message prescribes (orient and the designated read-only recovery tools). If the payload's tool name
cannot be determined, a bounded auto-deescalation — derived from the existing decay constants, not
a new tuning value — SHALL guarantee the block lifts without human config edits. Blocking remains
opt-in, carries `advisory: true`, and the hook continues to exit 0 in every case.

#### Scenario: The prescribed recovery call is allowed through at L4

- **GIVEN** panic level 4 in `experimental_blocking` mode
- **WHEN** the PreToolUse hook receives a payload whose tool is orient (or a designated read-only
  recovery tool)
- **THEN** the hook does not emit a block decision for that call, so the agent can execute the
  recovery its block message demanded

#### Scenario: An arbitrary tool is still blocked at L4

- **GIVEN** panic level 4 in `experimental_blocking` mode
- **WHEN** the hook receives a payload for a non-recovery tool
- **THEN** the block decision is emitted with `advisory: true`, exit code 0, as today

#### Scenario: An unparseable payload cannot trap the agent

- **GIVEN** panic level 4 and a hook payload from which no tool name can be parsed
- **WHEN** tool calls continue to arrive
- **THEN** the bounded auto-deescalation lifts the block within its disclosed window, with no
  human config edit required

### Requirement: WatcherSingletonIsAtomic

The background watcher's one-per-directory singleton SHALL be enforced with an atomic
create-exclusive claim on the PID file (the claim fails if the file exists), not a check-then-write
sequence, so two concurrent launches can never both proceed. Liveness of an existing claim SHALL
NOT be inferred from PID signal-0 aliveness alone: the PID file SHALL carry a staleness heuristic
(process start time or heartbeat) disclosed in the file, so a recycled PID does not suppress a
legitimate watcher indefinitely. A stale claim SHALL be replaceable without manual cleanup.

#### Scenario: Concurrent launches yield exactly one watcher

- **GIVEN** no watcher running for a directory
- **WHEN** two watcher processes start simultaneously
- **THEN** exactly one wins the atomic PID-file claim and runs; the other exits

#### Scenario: A recycled PID does not suppress a new watcher

- **GIVEN** a PID file whose PID now belongs to an unrelated process and whose staleness heuristic
  marks the claim stale
- **WHEN** a new watcher starts
- **THEN** the stale claim is replaced and the new watcher runs

### Requirement: InterventionalModeRequiresValidationAcknowledgement

Activating an interventional panic mode (`advisory` or `experimental_blocking`) via setup SHALL
consult the stored accuracy-gate verdict. The gate SHALL define a `CLEARED` verdict, emitted when
and only when every gate criterion is met — the gate itself never auto-activates anything. When the
verdict is not CLEARED, setup SHALL require an explicit acknowledgement flag (e.g.
`--acknowledge-unvalidated`) to proceed, stating which criteria are unmet — a disclosed, sayable
override, never a silent refusal or a silent activation. The false-positive measure SHALL be
presented as a resolved-by-decay proxy (an upper bound), never as a true false-positive rate, and
the validator SHALL read rotated telemetry files so the gate's minimum-episode floor is reachable
under telemetry rotation.

#### Scenario: Activation without a cleared gate requires acknowledgement

- **GIVEN** a project whose panic accuracy gate has not emitted CLEARED
- **WHEN** the user runs `setup --panic experimental_blocking` without the acknowledgement flag
- **THEN** setup declines to activate, lists the unmet criteria, and names the override flag
- **AND** with the flag, activation proceeds and the override is recorded/disclosed

#### Scenario: CLEARED is emitted only on full criteria

- **GIVEN** telemetry meeting the episode floor, FP-proxy target, and follow-through target
- **WHEN** the validation gate is computed
- **THEN** the verdict is CLEARED
- **AND** with any criterion unmet the verdict remains INSUFFICIENT_DATA or REVIEW_REQUIRED

#### Scenario: Rotated telemetry still counts

- **GIVEN** panic telemetry that has rotated the live file into numbered archives
- **WHEN** the validator computes the gate
- **THEN** episodes from rotated files are included, so long-running observation is not discarded

### Requirement: UpdateDetectsInstallMethodCorrectly

`openlore update` SHALL determine how the running openlore was installed from deterministic local
evidence (resolved package root compared against the npm global prefix, project `package.json`
dependency declaration, npx-cache and Homebrew path signals), with path matching agnostic to
separator style so Windows paths classify identically to POSIX paths. The command SHALL only
execute a mutating upgrade whose scope matches the proven install method: a global upgrade
(`npm install -g`) only for a proven global install, and for a project-local dependency it SHALL
print the per-project command (`npm install openlore@latest`) rather than mutating global state.
When the evidence is absent or contradictory the verdict SHALL be `unknown`, disclosed to the user
with manual upgrade instructions — never a guessed method that runs a mutating command.

#### Scenario: A project-local install is not upgraded globally

- **GIVEN** openlore running from `<project>/node_modules/openlore/` as a declared project
  dependency, with a newer version published
- **WHEN** the user runs `openlore update`
- **THEN** no `npm install -g` is executed
- **AND** the command reports the newer version and prints `npm install openlore@latest` as the
  project-scoped upgrade command

#### Scenario: A Windows global install is detected

- **GIVEN** openlore running from a Windows global npm path (backslash separators, under the npm
  global prefix)
- **WHEN** install-method detection runs
- **THEN** the method resolves to `npm-global`, identically to the equivalent POSIX path

#### Scenario: Indeterminate evidence is disclosed, not guessed

- **GIVEN** a module path matching no known install signal, or signals that contradict each other
- **WHEN** the user runs `openlore update`
- **THEN** the method is `unknown`, the user receives the manual upgrade instructions, and no
  mutating command is executed

#### Scenario: npx stays a no-op

- **GIVEN** openlore running from an npx cache path
- **WHEN** the user runs `openlore update`
- **THEN** the command explains that npx floats to the latest version and executes nothing

### Requirement: ExplicitConfigPathIsHonored

When the user passes the global `--config <path>` option on the command line, OpenLore SHALL read
(and, for commands that persist config, write) the current project's configuration from that path,
not from the default `<root>/.openlore/config.json`. The redirection applies only to the config
file for the primary invocation root; the `.openlore/` artifact directory is unchanged, and reads of
other repositories' configs (federation / spec-store peers) are never redirected. When `--config` is
not passed, resolution is byte-identical to the default.

#### Scenario: An explicit config path is read

- **GIVEN** a readable config file at `/elsewhere/config.json` and a project whose
  `.openlore/config.json` differs (or is absent)
- **WHEN** a command runs with `openlore --config /elsewhere/config.json …`
- **THEN** the command reads its configuration from `/elsewhere/config.json`

#### Scenario: The default is unchanged

- **GIVEN** no `--config` on the command line
- **WHEN** any command resolves configuration
- **THEN** it reads `<root>/.openlore/config.json` exactly as before

#### Scenario: Peer configs are not redirected

- **GIVEN** an explicit `--config` for the primary root
- **WHEN** a federation or spec-store operation reads a *different* repository's config
- **THEN** that peer read resolves to the peer's own `.openlore/config.json`, unaffected by the flag

### Requirement: CallGraphFreshnessWithoutTheCommitHook

The watcher (and the serve daemon) SHALL schedule a debounced background full rebuild when
the incremental stale region crosses its work budget or the repository's `.git` HEAD ref
changes (branch switch, pull), so call-graph freshness no longer depends on the post-commit
hook being installed. The rebuild rides the existing singleflight coordinator and atomic
swap; rapid successive triggers coalesce into one rebuild. The post-commit hook remains
supported as the fast path.

#### Scenario: A branch switch refreshes the graph unprompted

- **GIVEN** a repo with the watcher running and no post-commit hook installed
- **WHEN** the user switches branches, changing many files
- **THEN** one debounced background rebuild is scheduled, reads during it disclose
  staleness with the repair marker, and the graph converges without any manual command

### Requirement: DoctorCanApplyItsOwnRemediations

`openlore doctor --fix` SHALL execute exactly the remediations the corresponding read-only
checks print (re-running analysis, re-wiring a detected mis-wire via the install engine) —
nothing a check did not surface. In a TTY each mutating fix asks one confirmation;
`--yes` runs non-interactively. Bare `openlore doctor` SHALL remain read-only and
byte-compatible with its current output contract.

#### Scenario: One command from diagnosed to healthy

- **GIVEN** a repo where doctor reports a stale analysis and the legacy settings mis-wire
- **WHEN** the user runs `openlore doctor --fix --yes`
- **THEN** analysis is rebuilt and the wiring corrected, a re-run of `doctor` passes, and
  no other state was touched

### Requirement: AdaptiveHeapSizing

The `openlore` CLI SHALL size its own V8 heap to the machine so that a large repository analyzes
without the user setting any Node flag. When the default heap is smaller than a generous fraction of
the memory available to the process, the CLI SHALL re-execute itself once with
`--max-old-space-size` set to that fraction, then continue normally.

"Available memory" SHALL be the container/cgroup memory limit when the process runs under one, and
`os.totalmem()` otherwise — so a CI or container job sizes to its own limit rather than the host's,
and is not OOM-killed for over-allocating.

Re-execution SHALL be safe and quiet: it happens at most once (a marker prevents any loop), it is
skipped when the user has already set the heap (via `--max-old-space-size`, `NODE_OPTIONS`, or the
opt-out below), it preserves argv, environment, exit code, and the stdio streams unchanged (so the
stdio MCP server and any piped output are unaffected), and it emits a single line naming the chosen
heap so the behavior is observable rather than hidden.

#### Scenario: A large repository analyzes with no flag

- **GIVEN** a repository whose graph needs more heap than Node's default
- **AND** the user runs `openlore analyze` (or `install`) with no memory flag
- **WHEN** the CLI starts
- **THEN** it re-executes once with a heap sized to the available memory, the analysis completes, and
  a single line discloses the heap it chose

#### Scenario: The user's own heap choice is respected

- **GIVEN** the user has set `--max-old-space-size` or `NODE_OPTIONS`, or set the opt-out variable
- **WHEN** the CLI starts
- **THEN** it does not re-execute and does not override the user's choice

#### Scenario: Re-execution never loops

- **GIVEN** any invocation that re-executes to raise the heap
- **WHEN** the re-executed process starts
- **THEN** it sees the marker and does not re-execute again, regardless of outcome

#### Scenario: Container memory limit is honored

- **GIVEN** the process runs under a cgroup/container memory limit smaller than host RAM
- **WHEN** the CLI sizes its heap
- **THEN** it sizes to the container limit, not host RAM, so the container does not OOM-kill it

### Requirement: MemoryScalingIsObservableAndOverridable

The CLI SHALL expose a single documented escape hatch to disable adaptive heap sizing, and SHALL make
the active choice observable. Disabling it SHALL fall back to the current behavior (Node's default or
whatever the user set), unchanged.

#### Scenario: Adaptive sizing can be turned off

- **GIVEN** the documented opt-out is set
- **WHEN** the CLI runs
- **THEN** it does not re-execute or resize, and behaves exactly as it does today

### Requirement: ForceCleanupRequiresFullGeneration

The `generate --force` command SHALL remove stale domain directories only during a full,
unfiltered generation. When `--domains` limits generation, `--force` SHALL bypass cached stage
results without deleting unselected domains, and command help SHALL describe that distinction.
Shared configuration and RAG metadata SHALL retain the complete generated domain set.

#### Scenario: Filtered force generation keeps other domains

- **GIVEN** existing `auth` and `billing` domain specifications
- **WHEN** a user runs `openlore generate --force --domains auth`
- **THEN** generation refreshes `auth` and preserves `billing`

#### Scenario: ADR-only generation preserves domain metadata

- **GIVEN** existing generated domain metadata
- **WHEN** a user runs `openlore generate --adr-only`
- **THEN** ADR files are written without clearing the domain metadata view

### Requirement: StdioServerLifetimeIsBoundToStdin

The MCP stdio server's lifetime SHALL be its stdin. On stdin `end` or `close` the server SHALL run
its shutdown path — stopping the file watcher, closing the graph store, clearing timers — and exit,
regardless of which tool calls preceded it. Shutdown SHALL be idempotent and SHALL be the same path
used by `SIGINT` and `SIGTERM`, so no signal implements a partial teardown of its own. No resource
acquired during tool dispatch SHALL, by itself, keep the process alive after its transport closes.

#### Scenario: EOF ends the server after a watcher-starting tool call

- **GIVEN** an MCP stdio server that has served an `orient` call and started its file watcher
- **WHEN** the client closes stdin
- **THEN** the server stops the watcher, releases the graph store, and the process exits within a
  bounded shutdown window

#### Scenario: EOF ends the server before any tool call

- **GIVEN** an MCP stdio server that has completed `initialize` and served no tools
- **WHEN** the client closes stdin
- **THEN** the process exits — the behavior is the same whether or not a watcher was ever started

#### Scenario: An agent session leaves no zombie

- **GIVEN** a client that spawns the stdio server, issues several tool calls, and exits
- **WHEN** the client's process ends and its pipe closes
- **THEN** no OpenLore server process for that repository remains running

#### Scenario: Signals and EOF converge on one teardown

- **GIVEN** a running stdio server with a watcher and an open graph store
- **WHEN** it is shut down by stdin EOF, by `SIGINT`, or by `SIGTERM`
- **THEN** the same teardown runs in each case and running it twice is harmless

### Requirement: NoToolsCallIsAbandonedWithoutAnAnswer

Shutdown SHALL drain in-flight `tools/call` work BEFORE running its teardowns, which close the
stores and handles that work is reading. A call that finishes within the drain budget SHALL have its
response written as usual. Every call still in flight when the budget expires SHALL be answered with
a JSON-RPC error that says the server shut down before the call finished and that no result was
computed, and the process SHALL exit non-zero.

A call still computing when stdin reached EOF was killed by `process.exit`: no response line for its
id, no error object, nothing on stderr, and exit code 0 — a dropped answer indistinguishable from an
empty one. A teardown could not express this: a teardown is work shutdown STARTS, and this is work
it must WAIT FOR, already running and owning the response the caller is waiting on.

#### Scenario: A call finishes during the drain

- **GIVEN** a `tools/call` still computing when stdin closes
- **WHEN** it completes within the drain budget
- **THEN** its response is written and the exit code is unchanged

#### Scenario: A call outlives the drain budget

- **GIVEN** a `tools/call` still computing when the drain budget expires
- **WHEN** the process exits
- **THEN** that id carries a JSON-RPC error naming the shutdown, and the exit code is non-zero

#### Scenario: Teardowns do not run first

- **GIVEN** a shutdown with both registered teardowns and tracked in-flight work
- **WHEN** the shutdown runs
- **THEN** the work drains before any teardown runs, so a request about to answer is not turned into a failure

#### Scenario: Finished work does not delay the exit

- **GIVEN** a `tools/call` that has already returned
- **WHEN** a shutdown begins
- **THEN** it does not wait out the drain budget on that call

### Requirement: AFailedCommandExitsWithoutWaitingOutItsTimeout

A command that has reported a fatal error SHALL release its in-flight resources and exit promptly.
It SHALL NOT remain alive until an unrelated request timeout expires. The delay between the error
being reported and the process exiting SHALL be bounded and unrelated to the configured request
timeout.

#### Scenario: Generate exits after an unreachable provider

- **GIVEN** `openlore generate` configured with a request timeout of 120 seconds and a provider it
  cannot reach
- **WHEN** it reports `Failed to connect to LLM API`
- **THEN** the process exits non-zero promptly after that message rather than at the 120-second mark

#### Scenario: The exit delay does not track the timeout setting

- **GIVEN** the same failure
- **WHEN** the command is run with a larger configured request timeout
- **THEN** the time from the error message to process exit is unchanged

### Requirement: InjectionRelevanceGateIsDecidableInEveryShippedRetrievalMode

The task-scoped injection gate SHALL be decidable in every retrieval mode the product ships as a
default or fallback (hybrid, keyword/BM25). It SHALL NOT compare a score to a fixed constant: the
gate is the exact anchor of `PromptBriefingRequiresAnExactAnchor`, independent of hub status and
fan-in, so small and young repositories are not structurally excluded from injection.

#### Scenario: An exact identifier mention passes the gate in keyword mode

- **GIVEN** a freshly installed repository in zero-config keyword mode whose functions all have
  fan-in below the gate's fan-in criterion
- **WHEN** the `UserPromptSubmit` hook runs with a prompt that names an indexed function verbatim
  (e.g. "fix the bug where chargeCard rejects zero amounts")
- **THEN** `orient --inject` emits the injection block for that function

#### Scenario: A genuinely weak match gets no briefing

- **GIVEN** the same repository
- **WHEN** the hook runs with a prompt whose tokens match no indexed identifier and whose
  matches carry no hub or fan-in evidence
- **THEN** no briefing is emitted (the once-per-session line of `SilenceIsExplainedOncePerSession`
  aside)

### Requirement: InjectionSuppressionIsObservable

When the gate withholds a briefing, the verdict and the withhold reason SHALL be observable under
an opt-in debug switch, written to stderr only; stdout SHALL carry nothing but the injected block or
a line required by `SilenceIsExplainedOncePerSession`. Without the debug switch, output is
unchanged.

#### Scenario: Debugging why a block was suppressed

- **GIVEN** a prompt whose match fails the gate
- **WHEN** `orient --inject` runs with the debug switch enabled
- **THEN** stderr states the verdict (suppressed) and the reason, and stdout contains no briefing

### Requirement: DecisionApprovalDisplaysSafeContentOrigin

Every decision approval or verbose listing SHALL display whether its content is
`agent-recorded` or `llm-extracted`, and SHALL remove terminal control characters and
embedded line breaks from untrusted decision fields before rendering them.

#### Scenario: LLM text cannot forge an approval screen

- **GIVEN** an LLM-extracted rationale containing ANSI clear-screen controls and a forged
  approval line
- **WHEN** the CLI or interactive TUI renders the pending decision
- **THEN** the origin warning remains visible and the injected controls and line break do
  not alter the approval display

### Requirement: ViewerDisclosesAnalysisStaleness

The viewer SHALL disclose the freshness of the analysis it renders: each served artifact
SHALL carry its generated-at time (and the analyzed commit versus current HEAD where
recorded), and the UI SHALL surface a dismissible staleness indicator when the artifact
predates the latest commit touching analyzed files — consistent with the freshness discipline
every other OpenLore surface carries.

#### Scenario: A stale graph is not shown as current

- **GIVEN** an analysis artifact older than the current working tree
- **WHEN** the user opens `openlore view`
- **THEN** the UI shows a staleness indicator rather than presenting the old graph as current

### Requirement: OneShotOrientCarriesTheSameStalenessDisclosure

The one-shot CLI read paths that install wires as agent hooks — `orient --json --task` and
`orient --inject` — SHALL perform the same cited-file freshness check as the MCP handlers and
carry the same staleness disclosure: in `--json` output as a payload field, in `--inject` output
as a single factual line inside the injection block (within the token budget). Configured
injection budgets below the 68-token mandatory-frame floor SHALL be clamped to that floor. The check SHALL
never block, never wait on analysis from the hook (it MAY start the detached build that
`OneShotOrientSelfBootstraps` specifies), and never write to stdout outside the
JSON/injection block.

#### Scenario: A hook-driven orientation after an unindexed edit discloses staleness

- **GIVEN** a repository where a function was added to `src/payments.ts` after the last analyze
- **WHEN** the `UserPromptSubmit` hook runs `orient --inject` with a prompt matching that file
- **THEN** the emitted block includes a staleness line naming `src/payments.ts`, stdout contains
  only the block, and the hook exits 0

### Requirement: FirstRunCTAsAreGatedOnTheirPreconditions

A call-to-action printed by install or analyze SHALL NOT advertise a command whose precondition
is already known to fail against the state just built. When the precondition fails, the CTA SHALL
be omitted or replaced by a factual statement of why it does not apply to this repository.

#### Scenario: The prove pointer is not printed for a graph that cannot support it

- **GIVEN** `openlore install` on a repository whose just-built call graph has no function with
  two or more callers
- **WHEN** the install epilogue is printed
- **THEN** it does not advertise `openlore prove --estimate` as-is; it either omits the pointer
  or states that the repo is below prove's measured-projection threshold, with the measured value

### Requirement: PreconditionRefusalsCarryAReceipt

A command that refuses to run because a structural precondition fails SHALL name the measured
value and the required threshold, and SHALL suggest only applicable next actions.

#### Scenario: Prove explains its refusal

- **GIVEN** a repository where 0 functions have ≥ 2 callers
- **WHEN** `openlore prove --estimate` runs
- **THEN** the message states the measured count, the required count, and that nothing is wrong
  with the installation

### Requirement: FreshInstallEmptinessIsNotAWarning

When no spec source exists, first-run messages SHALL present it as the normal state ("no spec
source found") and SHALL NOT name `openlore generate` as a step.

#### Scenario: The spec-index skip note on a fresh install

- **GIVEN** a fresh `openlore install` in a repository with no spec source
- **WHEN** the index build reports the skipped spec index
- **THEN** the message is informational ("no spec source found") and does not name
  `openlore generate`

### Requirement: UninstallDisclosesWhatItKeeps

`openlore install --uninstall` SHALL end its summary by naming the paths it deliberately keeps
(the `.openlore/` data directory: index, decisions, memories; and each skill directory copied by
`openlore setup`) and the command to remove them. It SHALL NOT delete them.

#### Scenario: Uninstall names the kept data directory

- **GIVEN** a repository with an initialized `.openlore/` store
- **WHEN** `openlore install --uninstall` completes
- **THEN** the summary lists `.openlore/` as kept and shows how to delete it

#### Scenario: Uninstall names what it keeps

- **GIVEN** a repository with `.openlore/` and skills copied by `openlore setup`
- **WHEN** `openlore install --uninstall` completes
- **THEN** no hook entry calls OpenLore, and the summary lists `.openlore/` and the copied skills as
  kept, with the command to remove each

### Requirement: UninstallDisclosesTheUserScopeItRemoves

A removal that touches the USER scope rewrites files outside the repository the command was run in
and affects every repository on the machine. Each reported change SHALL name its ABSOLUTE path and
its scope, so a user-scope file can never be mistaken for a repo-local file of the same name, and a
user-scope removal SHALL additionally state, in words, that it affects all repositories and name
`--repo-only` as the way to uninstall one repository only. The install direction already states its
all-repositories consequence; the removal direction SHALL state it at least as plainly.

#### Scenario: A per-repo uninstall says that it unwired every repository

- **GIVEN** a user-scope install, and `openlore install --uninstall` run inside one repository
- **WHEN** the command strips the OpenLore entries from the user-scope configuration
- **THEN** the reported change names the absolute path of that file and marks it as user scope
- **AND** the summary states that this affects all repositories and names `--repo-only`

#### Scenario: `--repo-only` makes no all-repositories claim

- **GIVEN** `openlore install --uninstall --repo-only`
- **WHEN** the command completes
- **THEN** the user-scope entries are left in place, the summary says so, and no
  all-repositories consequence is stated

### Requirement: PreviewsNeverPrintUntouchedConfiguration

`--dry-run` previews render files that hold the user's private configuration and credentials
(`~/.claude.json` carries an `signedInAccount` block and per-MCP-server `env` blocks). A preview SHALL
show only the ACTUAL changed hunks, each inside a bounded context window, and SHALL NOT render an
untouched key merely because it lies between two changed lines. Every rendered line SHALL pass
through the repository's secret redaction first, so a credential inside a genuinely changed hunk is
never echoed. A changed region too large to diff precisely SHALL be reported as such with a bounded
excerpt, never dumped.

#### Scenario: A key-order shift does not print the file

- **GIVEN** a large user-scope configuration whose OpenLore-managed keys changed and were re-ordered
- **WHEN** `openlore install --dry-run` previews it
- **THEN** the preview is bounded, and untouched keys far from the change — including the
  `signedInAccount` block and other servers' `env` values — do not appear

### Requirement: DoctorsConfigVerdictIsSupportedByItsEvidence

`openlore doctor`'s configuration check SHALL report a passing verdict only when the configuration it
examined would actually be usable by the commands that read it. A configuration that causes a primary
command to fail SHALL NOT receive a passing verdict from `doctor`. The check's summary text SHALL
describe what it verified, and SHALL NOT claim coverage — such as "all keys known and well-typed" —
broader than the validation it performed.

#### Scenario: A config that crashes analyze does not pass doctor

- **GIVEN** a `.openlore/config.json` missing a section `openlore analyze` requires
- **WHEN** `openlore doctor` runs in that repository
- **THEN** its configuration check reports a finding naming the missing key and the remedy, and does
  not report a clean verdict

#### Scenario: A sound config still passes

- **GIVEN** a configuration written by `openlore init`
- **WHEN** `openlore doctor` runs
- **THEN** the configuration check passes and adds no findings

#### Scenario: The verdict text matches the coverage

- **GIVEN** a configuration containing a field the validator does not type-check
- **WHEN** `openlore doctor` reports the configuration check
- **THEN** its summary does not assert that every value was type-checked

### Requirement: DoctorAndTheCommandsAgreeAboutConfiguration

`doctor` and the commands that consume configuration SHALL derive their verdicts from the same
validator, so the two cannot disagree about the same file. A configuration rejected by a command
SHALL be reported as a finding by `doctor`, and one `doctor` passes SHALL be accepted by the
commands.

#### Scenario: Both surfaces reach the same conclusion

- **GIVEN** any `.openlore/config.json`
- **WHEN** `openlore doctor` and `openlore analyze` are both run against it
- **THEN** either both accept it, or `doctor` reports a finding describing why the command rejected it

#### Scenario: Doctor recognizes a backward-compatible default

- **GIVEN** a previously valid config missing a newly required nested field with a canonical default
- **WHEN** `openlore doctor` and a command both read it
- **THEN** both use the same in-memory default, `doctor` names the compatibility value and unchanged
  file, and its remediation does not recommend destructive reinitialization

### Requirement: ReviewMarkdownEscapesHeadControlledText

The `openlore review` Markdown renderer SHALL treat every value originating from the diffed head —
symbol names, signatures, file paths and basenames, rename/drift messages — as untrusted text: it
SHALL neutralize backticks so no value can close its code span, escape HTML-significant
characters, and strip the sticky-comment marker substring from interpolated values, so that no
head-controlled content can inject Markdown structure, mentions, or a second sticky marker into a
comment posted with the repository's token.

#### Scenario: A backtick filename cannot break out of its code span

- **GIVEN** a PR whose head adds a function in a file whose name contains a backtick followed by
  Markdown (a fake section header and an `@mention`)
- **WHEN** `openlore review` renders the briefing
- **THEN** the hostile name renders as inert literal text inside its span; no new Markdown
  section, mention, or formatting appears

#### Scenario: A smuggled sticky marker cannot hijack the comment

- **GIVEN** a head-controlled symbol name containing the literal `<!-- openlore-review -->`
- **WHEN** the briefing is rendered and posted
- **THEN** the marker substring is stripped from the interpolated value, so exactly one sticky
  marker (the renderer's own, on line 1) exists in the comment body

### Requirement: ReviewDisclosesStaleOrFailedAnalysis

When the shared blast-radius confidence boundary reports that graph-relevant source has diverged
from the analysis index, or the CI analyze step failed and a pre-existing index may have been
used, the review briefing SHALL carry an explicit caveat naming the condition. A stale-index
caveat SHALL include the commit at which the index was built. The renderer SHALL use this shared
freshness result rather than introducing a second commit-comparison rule, so a docs-only commit
does not incorrectly make the code graph stale.

#### Scenario: A stale index is named, with its build commit

- **GIVEN** an analysis index built at commit `<sha>` and graph-relevant source divergence reported
  by the shared confidence boundary
- **WHEN** `openlore review` composes the briefing
- **THEN** the caveats include "blast radius reflects a stale index (built at `<sha>`)"

#### Scenario: A swallowed analyze failure surfaces in the briefing

- **GIVEN** the bundled Action's analyze step fails on a PR
- **WHEN** the review step still runs and posts the briefing
- **THEN** the briefing carries a caveat that the index build failed, so the reader knows the
  blast radius may be incomplete or stale

#### Scenario: A configured policy gate attempts to publish its evidence before failing

- **GIVEN** the bundled Action runs `openlore review` with `blastRadius.block` configured
- **WHEN** the CLI returns its reserved policy-gate exit code
- **THEN** the Action attempts to post or update the briefing before propagating the gate failure
- **AND** a comment API failure remains advisory but does not suppress the configured policy gate
- **AND** an unrelated CLI execution error is not classified as a policy finding merely because
  an output file exists

### Requirement: ServeTokenAtRestIsOwnerOnly

The serve daemon SHALL write its discovery descriptor (`.openlore/serve.json`), which can carry
the daemon auth token, with owner-only permissions (0o600, enforced by an explicit chmod after
write so the process umask cannot widen it). The token is the credential that separates "any
local process" from authorized callers; it SHALL never rest world-readable. This is the
write-side complement of `harden-serve-descriptor-trust`, which hardens reading an untrusted
descriptor.

#### Scenario: The descriptor is not world-readable

- **GIVEN** a daemon started with a token (flag or environment)
- **WHEN** `serve.json` is written
- **THEN** its file mode is 0o600 regardless of umask; on platforms without POSIX modes the
  limitation is disclosed, not silently ignored

### Requirement: ServeStartIsSingleInstanceUnderRace

Daemon startup SHALL hold an exclusive-create lockfile across the discover-probe → bind →
write-descriptor window, so two concurrent starts for one root (for example, two MCP clients
racing through `ensureServeDaemon`) resolve to exactly one daemon: the loser reuses the winner's
descriptor instead of binding a second port, running a second watcher on the same analysis
directory, or orphaning the first daemon by overwriting its descriptor. The lock reuses the
existing decisions-lock exclusive-create shape. A stale PID-bearing ownership lock SHALL be
reclaimed. A lock namespace gate whose PID-bearing owner is dead and which is older than the
namespace-gate bound SHALL be reclaimed by exactly one contender (#808). A malformed lock, or a
gate whose owner is alive, unknown, or younger than the bound, SHALL fail closed with bounded,
actionable manual-recovery guidance rather than wait forever or permit a second daemon.

#### Scenario: Two concurrent starts yield one daemon

- **GIVEN** two processes calling daemon startup for the same root at the same moment
- **WHEN** both run the single-instance check concurrently
- **THEN** exactly one binds and writes the descriptor; the other returns the winner's endpoint;
  exactly one watcher runs on the analysis directory

#### Scenario: A stale ownership lock is recovered safely

- **GIVEN** a starter that died after writing its PID-bearing ownership lock
- **WHEN** a later start finds the stale lockfile
- **THEN** the stale lock is detected and recovered (the decisions-lock discipline) and startup
  proceeds

#### Scenario: A gate left by a dead process is reclaimed once

- **GIVEN** a lock namespace gate older than the bound whose PID-bearing owner is dead
- **WHEN** several contenders find it at once
- **THEN** exactly one removes it, and the lock it guards still has at most one owner

#### Scenario: An ambiguous abandoned lock fails closed

- **GIVEN** a malformed ownership lock or stranded lock namespace gate
- **WHEN** a later starter cannot prove that automatic reclamation is safe
- **THEN** startup stops after a bounded wait and reports the exact operator cleanup condition
  without binding a second daemon

### Requirement: ServeLifecycleDiscoveryIsCoordinated

The daemon SHALL publish a validated `ready` descriptor only after its watcher, teardown, repair
host, and signal handlers are initialized. Teardown SHALL announce `draining` before acknowledging
shutdown, reject new tool work, and remove the descriptor only after rebuild, watcher, listener,
and cache cleanup. CLI stop SHALL retain the per-root lifecycle lock until that removal. Ordinary
MCP and Pi readers SHALL treat `draining` as unavailable. A later lifecycle owner MAY restore
`ready` only when an authenticated root/PID/token health proof says teardown never began.

#### Scenario: A replacement waits for teardown

- **GIVEN** a daemon that has announced `draining` while a rebuild or watcher is still active
- **WHEN** another client starts or discovers a daemon for the same root
- **THEN** it does not dispatch to the draining endpoint or bind a replacement until the old
  descriptor is removed after cleanup

#### Scenario: A stopper crashes before requesting shutdown

- **GIVEN** a verified healthy daemon whose descriptor was changed to `draining` but whose health
  response says teardown did not begin
- **WHEN** a later lifecycle owner acquires the root lock
- **THEN** it MAY restore `ready` and reuse or stop that exact authenticated daemon

### Requirement: ServeNetworkBindHasTrustedDiscovery

A network-visible serve bind SHALL require a token and SHALL use only wildcard `0.0.0.0` or `::`.
Its descriptor SHALL publish the corresponding loopback address, and every reader SHALL format
IPv6 loopback with URL brackets. Concrete non-loopback interface binds SHALL be rejected because
they cannot expose the same listener through the trusted loopback descriptor boundary.

#### Scenario: IPv6 wildcard discovery remains reusable

- **GIVEN** a token-protected daemon bound to `::`
- **WHEN** CLI, MCP, or Pi reads and probes its descriptor
- **THEN** discovery uses `http://[::1]:PORT` and reuses the authenticated daemon

### Requirement: ServeTeardownDrainsInFlightRebuilds

Daemon teardown SHALL await any in-flight forced rebuild before the process exits, with a bounded
wait whose expiry is disclosed rather than silent; and the idle self-shutdown reaper SHALL be
suppressed while a rebuild is in flight, so a daemon is never reaped or hard-exited mid-rebuild,
leaving a logically half-rebuilt store.

#### Scenario: SIGTERM during a rebuild exits cleanly

- **GIVEN** a daemon mid-way through a triggered `analyze --force`
- **WHEN** it receives SIGTERM
- **THEN** teardown waits for the rebuild to finish (or discloses that the bounded wait expired)
  before `process.exit`, and the store reconciles healthy afterward

#### Scenario: A long rebuild does not look idle

- **GIVEN** a daemon with no incoming requests whose rebuild outlasts the idle window
- **WHEN** the idle timer would fire
- **THEN** the reaper is suppressed until the rebuild completes, then idle accounting resumes

### Requirement: VerificationCliLabelsEvidenceAndCompositeScores

The `verify` command SHALL label direct LLM judgments with the judging model,
deterministic fallbacks as deterministic, and deterministic comparisons over LLM
predictions with the prediction model. File, domain, and report aggregates SHALL be
named as weighted mixed-evidence composites and SHALL expose their basis.

#### Scenario: Terminal verification output does not hide provenance

- **GIVEN** a verification report containing LLM-derived and deterministic inputs
- **WHEN** the CLI renders file results and the summary
- **THEN** each metric identifies its evidence source and each aggregate identifies its
  mixed-evidence composition

### Requirement: HookInstallersTargetTheEffectiveHooksDir

Every openlore git-hook installer (enforcement, decisions and its post-commit companion, drift,
blast-radius, impact-certificate, and refresh-stories) SHALL install into the hooks directory git actually consults — resolved via
`git rev-parse --git-path hooks`, honoring `core.hooksPath`, worktrees, and `$GIT_DIR` — never a
hard-coded `.git/hooks`. When the effective directory is owned by a hook manager, the installer
SHALL either wire the openlore block through that manager's script (same marker discipline) or
emit an explicit, actionable warning naming the manager and the required wiring; it SHALL NOT
print a success message for a hook git will never execute. `openlore doctor` SHALL verify the
gate's reachability: an openlore hook block present and executable in the effective hooks
directory, with a shadowed `.git/hooks` install reported as "installed but unreachable".

#### Scenario: A custom hooksPath repo gets a working gate

- **GIVEN** a repository with `core.hooksPath` pointing outside `.git/hooks`
- **WHEN** the user runs any OpenLore hook installer
- **THEN** the hook block lands in the configured hooks directory and a subsequent `git commit`
  actually runs the gate

#### Scenario: A hook manager is disclosed, not silently bypassed

- **GIVEN** a repository managed by a hook manager the installer cannot safely wire
- **WHEN** the installer runs
- **THEN** it emits a warning naming the manager, the effective hooks directory, and the wiring
  to add — and does not print the plain success line

#### Scenario: Doctor detects an unreachable gate

- **GIVEN** an openlore hook file in `.git/hooks/pre-commit` and a later-configured
  `core.hooksPath` that shadows it
- **WHEN** the user runs `openlore doctor`
- **THEN** the report names the gate as installed but unreachable by git, with the fix

### Requirement: MachineJsonEnvelopesCarrySchemaVersion

CLI commands that emit a machine-consumed JSON envelope (`openlore enforce --json`,
`openlore review --format json`) SHALL include a `schemaVersion` field, following the versioning
discipline the decisions store already practices, so CI consumers receive an explicit
compatibility signal when the envelope shape evolves.

#### Scenario: CI can detect an envelope shape change

- **GIVEN** a CI job parsing `openlore enforce --json`
- **WHEN** the envelope is emitted
- **THEN** it carries `schemaVersion`, and a future breaking re-shape increments that value
  instead of changing fields silently

#### Scenario: The field is additive

- **GIVEN** an existing consumer of the current envelope
- **WHEN** it parses output from the updated CLI
- **THEN** all previously documented fields are unchanged and the new key can be ignored

### Requirement: ChangeStatusIsComputedFromDocumentedEvidence

`openlore change-status` SHALL compute each open change's status from the documented evidence
signals — the `change: <name>` marker scan over `src/` (with file:line receipts) and the
per-requirement presence of the change's delta requirements in the target main spec (keyed by
requirement name within the target domain) — via a fixed verdict rule table (`built`,
`built-unmarked` with the verify-against-code caveat verbatim, `partially-built`, `unbuilt`,
`not-assessed` with the parse error). Every output SHALL state that the verdict reflects
evidence signals, not runtime correctness. `--table` SHALL emit only the open-changes table
body in the audit file's format to stdout, and tasks.md checkboxes SHALL appear only as a
display column, never as a verdict input. When the `openspec` validator cannot be run (the binary
is missing or not executable), the validation receipt SHALL say `not assessed` with the reason; it
SHALL NOT be reported as a failed validation and SHALL NOT lower the verdict.

#### Scenario: Synced-but-unmarked carries the caveat

- **GIVEN** a change whose delta requirements are all present in the main spec and whose name
  appears in no `src/` marker
- **WHEN** `change-status` runs on it
- **THEN** the verdict is `built-unmarked` with the per-requirement sync receipts and the
  verify-against-code caveat, and the evidence-not-correctness statement is present

#### Scenario: A malformed delta is not-assessed

- **GIVEN** a change whose spec delta fails to parse
- **WHEN** `change-status` runs
- **THEN** the verdict is `not-assessed` with the parse error — never `unbuilt`

#### Scenario: The openspec binary is missing

- **GIVEN** an open change and a `PATH` with no `openspec` binary
- **WHEN** `change-status` runs
- **THEN** the validation receipt is `not assessed` and names the missing CLI
- **AND** the verdict is the one the evidence signals give, and the change is not an archivable
  candidate

### Requirement: EnforcementJsonUsesVersionedSeverityVocabulary

`openlore enforce --json` SHALL identify its serialized contract as `schemaVersion: 2`. Every finding
in its `blocking`, `advisory`, and `off` arrays SHALL use the canonical severity vocabulary `info`,
`warning`, `error`, or `critical`. Version 2 SHALL replace the legacy warning spelling `warn` with
`warning` so consumers can migrate with an explicit envelope version.

#### Scenario: Enforcement JSON declares the normalized contract

- **GIVEN** an enforcement run that emits a warning-level governance finding
- **WHEN** the caller requests JSON output
- **THEN** the envelope reports `schemaVersion: 2`
- **AND** the finding severity is `warning`, not `warn`

### Requirement: DriftHookDistinguishesFailureFromDrift

The drift CLI SHALL exit with distinct codes for "drift found" and "the check could not run"
(missing configuration, not a git repository, or an internal error), and the
installed pre-commit drift hook SHALL branch on that code: drift blocks with the drift message;
a could-not-check outcome SHALL be reported honestly as an infrastructure failure with its
reason, SHALL NOT block the commit (blocking on infrastructure failure is never implied), and
SHALL NOT be labeled as detected drift. The hook SHALL prefer a repo-local `openlore` binary
when one is present, and any fallback to a published version SHALL be disclosed in the hook
itself.

#### Scenario: A missing config is not "drift"

- **GIVEN** the installed drift hook in a repo with no openlore configuration
- **WHEN** a commit is made
- **THEN** the hook reports that drift could not be checked and why
- **AND** the commit proceeds, and no "Spec drift detected!" message is printed

#### Scenario: Real drift still blocks with the drift message

- **GIVEN** staged changes producing drift at or above the hook's threshold
- **WHEN** a commit is made
- **THEN** the CLI exits with the drift-found code and the hook blocks with the drift message,
  exactly as before

#### Scenario: The failure branch does not swallow evidence

- **GIVEN** the drift CLI throwing an internal error under the hook
- **WHEN** the hook reports the could-not-check outcome
- **THEN** the underlying error reason is visible in the hook output, not discarded

### Requirement: ASpeclessRepositoryIsASupportedStateEverySurfaceNamesTheSameWay

A repository with no spec source SHALL be reported as a state of the repository, never as an error
and never as a check that could not run. Every surface that reports the state SHALL use one shared
sentence, so two surfaces can never frame the same tree differently. The drift CLI SHALL exit 0 in
that state, and SHALL disclose in its machine-readable output that spec drift was not assessed, so
a reader cannot mistake the zeroed counts for a proven in-sync verdict.

#### Scenario: drift and doctor agree about a spec-less tree

- **GIVEN** a repository with an OpenLore config and no spec source
- **WHEN** `drift` and `doctor` are each run on it
- **THEN** both report the state with the same sentence, neither labels it an error, and `drift`
  exits 0

#### Scenario: The machine-readable answer discloses what was not assessed

- **GIVEN** a repository with no spec source
- **WHEN** `drift --json` is run
- **THEN** the result carries the `no-spec-source` reason, the spec-source ids looked for, and a
  statement that spec drift was not assessed, beside its zeroed counts

#### Scenario: The pre-commit hook stays quiet in a spec-less repository

- **GIVEN** the installed drift hook in a repository with no spec source
- **WHEN** a commit is made
- **THEN** the hook reports no could-not-check outcome and the commit proceeds

### Requirement: DriftSummariesRenderEveryIssueKind

Every drift summary surface — the CLI summary block, the pre-commit hook's embedded summary, and
the issue-kind labels — SHALL render every issue kind the detector can count, including the
memory-staleness kinds (`memoryDrifted`, `memoryOrphaned`). A run SHALL never print a
"no issues" summary while exiting non-zero for detected drift.

#### Scenario: A memory-only drift run is summarized truthfully

- **GIVEN** a drift run whose only issues are memory-staleness kinds
- **WHEN** the summary is printed
- **THEN** the summary lists the memory-kind counts
- **AND** "No issues found" is not printed alongside a "Drift detected" exit

#### Scenario: The hook summary matches the CLI summary's reach

- **GIVEN** the installed hook rendering its embedded issue summary
- **WHEN** memory-staleness issues are present in the JSON it parses
- **THEN** those counts appear in the hook's summary line like any other kind

### Requirement: WindowsInvocationResolvesOrDiscloses

The package-manager commands used by `openlore update` for install evidence and upgrades, and every
launch command written into a generated agent config (MCP server entries, hooks, slash commands),
SHALL be resolvable on the platform where it will run. On Windows, `npm` and `npx` invocations SHALL
be emitted or spawned through an explicit launchable invocation, owned by one shared
platform-resolution helper rather than per-site fixes. The project SHALL additionally state its
platform support explicitly: either Windows is exercised by CI, or the documentation declares its
support tier and `doctor` discloses it at runtime — a platform is never implied-working while
known-broken.

#### Scenario: `openlore update` executes its upgrade on Windows

- **GIVEN** a Windows machine where the install method resolves to a runnable upgrade command
- **WHEN** `openlore update` runs the upgrade
- **THEN** the spawn resolves the platform's executable form of `npm` and runs it, instead of
  failing ENOENT and reporting exit code 127

#### Scenario: A generated config launches on the platform that generated it

- **GIVEN** `openlore install` run on Windows wiring an MCP client that spawns the server directly
- **WHEN** the client starts the configured command
- **THEN** the written command is executable on win32 (not a bare `npx` the client cannot
  resolve), and configs generated on macOS/Linux are unchanged

#### Scenario: Support is stated, not implied

- **GIVEN** a user evaluating OpenLore on Windows
- **WHEN** they consult the README or run `openlore doctor`
- **THEN** they find either CI-backed Windows support or an explicit best-effort tier statement —
  never silence that implies parity

### Requirement: TelemetryGateAndDisclosureAreHonest

The telemetry opt-in gate SHALL enable telemetry only for an explicitly truthy value and
SHALL NOT treat `0`/`false` as enabling. The user-facing disclosure SHALL enumerate every
domain telemetry records (tool calls with agent identity and latency, error message strings,
decision titles, and lease events), not only the lease-measurement framing, and SHALL note
the local-only, gitignored, rotated bound.

#### Scenario: Opting out actually opts out

- **GIVEN** `OPENLORE_TELEMETRY=0` in the environment
- **WHEN** any telemetry-emitting path runs
- **THEN** no telemetry is written

#### Scenario: The disclosure matches what is recorded

- **GIVEN** the telemetry documentation
- **WHEN** a user reads what telemetry collects
- **THEN** it enumerates the recorded domains including error strings and decision titles,
  so the disclosure is not narrower than the content

### Requirement: ReviewCorpusCommandContract

The CLI SHALL expose a corpus-review command that compares the governance corpus at a base
reference against a head reference and reports the intent findings and verdict. Both references
SHALL accept either a git revision or a directory path, and the working tree SHALL be the default
head. The command SHALL support a human-readable mode and a machine-readable JSON mode carrying the
same findings and verdict.

The command SHALL exit successfully when the verdict is no-review-needed and when review is
recommended but no finding is classified blocking under the active enforcement policy; it SHALL
exit 1 when at least one finding is blocking. Operational or configuration failures SHALL exit 2.
A base reference that git cannot resolve SHALL be disclosed as an operational resolution failure
and SHALL NOT be silently replaced by a different reference — the same base-reference honesty the
other between-revisions commands follow.

All machine-readable output SHALL be written to standard output and all diagnostics to standard
error, so the JSON mode is pipeable. The command SHALL be deterministic: repeated runs against the
same two states produce byte-identical output, with no timestamps in the compared payload.

#### Scenario: The command reports findings and a verdict

- **GIVEN** a branch whose corpus weakened a requirement relative to its base
- **WHEN** the corpus-review command runs against that base
- **THEN** it prints each finding with the artifact, the finding code, and the reason
- **AND** it prints the verdict with the reasons that produced it

#### Scenario: Advisory findings do not fail the command

- **GIVEN** a corpus change whose findings are all advisory under the active policy
- **WHEN** the command runs
- **THEN** the findings are reported and the command exits successfully

#### Scenario: An unresolvable base reference is disclosed

- **GIVEN** a base reference git cannot resolve
- **WHEN** the command runs
- **THEN** the failure to resolve is stated explicitly
- **AND** the command does not quietly review against a different reference

#### Scenario: JSON output is pipeable

- **GIVEN** the command invoked in its machine-readable mode
- **WHEN** its standard output is captured
- **THEN** the captured bytes parse as the documented payload with no diagnostic text mixed in

### Requirement: ScopeEveryTlsOptoutToOneNetworkSurfaceAddNoUnionSwitch

This domain SHALL conform to the canonical statement of decision `b8520b68`, which lives in the
`llm` domain — see [llm/spec.md](../llm/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `b8520b68` recorded in the `llm` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [llm/spec.md](../llm/spec.md)

> Decision pointer: b8520b68 — "Scope every TLS opt-out to one network surface; add no union switch" is recorded in `openspec/specs/llm/spec.md`; it also affects this domain.

### Requirement: AgentLoopEnforcementHook

`openlore enforce` SHALL provide an `--agent-hook` mode that emits the same governance finding
set as the commit gate, shaped for the agent loop: a concise, remediation-first rendering on
stderr and an exit-code contract matching Claude Code and Codex Stop-hook semantics — exit 2 (block, stderr fed
back to the agent) ONLY when at least one finding resolves to `blocking` through
`enforcement.policy`, exit 0 otherwise. Infrastructure failure (a throw, an unavailable source)
SHALL degrade to a caveat and exit 0, never a block. The mode SHALL be wireable into
`.claude/settings.json`, `.codex/hooks.json`, or both by the installer only on explicit request, reusing the existing
corrupt-settings refusal (settings that exist but do not parse are never overwritten). The
existing git pre-commit `--hook` mode and the advisory-by-default doctrine are unchanged.

Installed agent hooks SHALL resolve the Git repository root before enforcement so a host session
started in a repository subdirectory evaluates the same project-level policy and findings.

#### Scenario: A blocking finding stops the turn with an actionable message

- **GIVEN** an `enforcement.policy` mapping a finding code to `blocking` and a working tree
  that triggers that finding
- **WHEN** the agent host runs `openlore enforce --agent-hook` at a Stop/PostToolUse hook
- **THEN** the process exits 2 and stderr leads with the finding's remediation (when its code
  declares one), so the agent can act in the same loop

#### Scenario: No declared policy never blocks the loop

- **GIVEN** a repository with no `enforcement.policy`
- **WHEN** `--agent-hook` runs with advisory findings present
- **THEN** the process exits 0 and the findings render as a one-line-each advisory summary

#### Scenario: Infrastructure failure is a caveat, not a block

- **GIVEN** a finding source that throws (e.g. no analysis cache)
- **WHEN** `--agent-hook` runs
- **THEN** the failure is reported as a caveat and the process exits 0

#### Scenario: The installer refuses to clobber corrupt settings

- **GIVEN** a `.claude/settings.json` or `.codex/hooks.json` that exists but is not valid JSON
- **WHEN** the user requests agent-hook installation via `openlore setup`
- **THEN** the installer refuses with an explanatory error and leaves the file untouched

#### Scenario: A nested agent session enforces the repository policy

- **GIVEN** an installed agent hook and a host session whose working directory is a repository subdirectory
- **WHEN** the Stop hook runs
- **THEN** enforcement resolves the Git repository root and evaluates the root `.openlore/config.json`

### Requirement: ShardSelectionIsResolvedHonestlyOrRefused

`analyze --shard <name>` SHALL resolve each repeatable name against the detected or configured
shard list. An unrecognized name SHALL be a fatal error naming available shards and nearest
candidates; it SHALL NOT fall back to a full analyze, `root`, or an empty selection.

`--shard` without an existing graph index SHALL perform a full analysis and disclose that scoping
was not applied. `--shard` combined with `--force` SHALL perform a full rebuild and disclose that
definition. A scoped epilogue SHALL name recomputed shards, retained shards with their freshness
and last-recomputed timestamp, frontier size, explicitly stale files, and the receipt path. It
SHALL NOT describe the run as a complete repository analysis.

#### Scenario: A misspelled shard is refused, not silently widened

- **GIVEN** `--shard payments-api` where the available shards are `payments`, `api`, and `root`
- **WHEN** the command runs
- **THEN** it exits fatally with the available and nearest candidates and performs no analysis

#### Scenario: No index means a disclosed full analysis

- **GIVEN** `--shard payments` on a repository with no existing index
- **WHEN** the command runs
- **THEN** a full analysis is performed and the output states that scoping was not applied

#### Scenario: Force has one explicit meaning

- **GIVEN** an existing index and `analyze --shard payments --force`
- **WHEN** the command runs
- **THEN** it performs and reports a full rebuild rather than a partial forced extraction

### Requirement: ReuseWatcherRepositorydeltaSemanticsForAncestorBundleCatchup

The system SHALL apply clean ancestor bundle catch-up changes through the same repository-scoped watcher mutation path used for live updates.

> Decision recorded: fbf129f7
> Date: 2026-08-30

#### Scenario: The decision requirement is enforced

- **GIVEN** approved decision `fbf129f7`
- **WHEN** the affected behavior is evaluated
- **THEN** The system SHALL apply clean ancestor bundle catch-up changes through the same repository-scoped watcher mutation path used for live updates.

### Requirement: InstallWiresEveryFutureRepoByDefault

Bare `openlore install` SHALL, by default and with no flags, register the MCP server, the
orientation hooks, and the agent-instruction block at the *user* scope for every detected or explicitly selected adapter that
supports one — combining repository, home, and PATH evidence — using the same managed, marker-identified entries as
per-repo install; an explicit `--agent` SHALL narrow both scopes, on install and on
uninstall alike. When run inside a git repository it SHALL additionally wire and index that
repository immediately. After one install, opening any git repository with a wired agent SHALL reach
the MCP server and trigger the existing background cold-start bootstrap without any further
command, ever. An adapter with no user scope SHALL fall back to per-repo wiring with an
honest note, never a failure. `--repo-only` SHALL confine wiring to the current repository, and
`--uninstall` SHALL remove only OpenLore-managed entries from both scopes. Where both scopes
are wired, the agent's own resolution decides what runs — for Claude Code, one MCP server by
name, but BOTH scopes' hooks and instruction blocks — and the documentation SHALL state that
plainly rather than implying the repo scope supersedes the user scope.

#### Scenario: One command, then every repo just works

- **GIVEN** a user who ran bare `openlore install` once, anywhere
- **AND** a git repository that has never seen an OpenLore command
- **WHEN** the agent opens that repository and issues its first directory-bearing tool call
- **THEN** the MCP server is reachable and the cold-start bootstrap builds the index in the
  background, and the first response carries a one-line first-touch disclosure

#### Scenario: Scope control remains for those who want it

- **GIVEN** a user who runs `openlore install --repo-only` in a repository
- **WHEN** the command completes
- **THEN** only that repository is wired, no user-scope entry is written, and the summary
  says so

#### Scenario: A user-scope config OpenLore does not own is never lost

- **GIVEN** a user-scope configuration file that another agent owns and writes
- **WHEN** install would write it, and it does not parse as JSON, is a symbolic link, or has
  changed since OpenLore read it
- **THEN** OpenLore refuses that write, names the cause, leaves the file exactly as it was, and
  writes no instruction block claiming a registration it did not make — and the command still
  wires the current repository and exits 0

#### Scenario: Unsupported adapter degrades honestly

- **GIVEN** an adapter with no user-scope configuration surface
- **WHEN** the user runs bare `openlore install`
- **THEN** the summary lists that adapter as wired per-repo only (or skipped outside a
  repo) with one explanatory line, and the command exits 0

### Requirement: AutoInitIsConsentGuarded

Background auto-initialization SHALL apply only to git work trees; SHALL be suppressible per
repo (`autoInit: false` in `.openlore/config.json`) and per environment
(`OPENLORE_NO_AUTO_ANALYZE`); SHALL disclose its first run in a repo with a single
non-blocking notice naming what was built, where it landed, and how to opt out; and SHALL
degrade to a signatures/keyword-only build with an explicit degradation disclosure above a
file-count ceiling. Auto-init SHALL never block a tool call, never write outside the repo's
`.openlore` directory and the user-level cache, and never run twice concurrently for one repo.
Auto-init SHALL NOT install a git hook: writing executable repository configuration into a
repository the user has run no command in is a different consent class from building a local
index, and a one-line disclosure in a tool response is not consent for it. The commit gate is
wired by an explicit `openlore install` only.

#### Scenario: Non-repo directory is never indexed

- **GIVEN** a directory-bearing tool call whose directory is not inside a git work tree
- **WHEN** the cold-start bootstrap evaluates it
- **THEN** no analysis is started and the response carries the ordinary not-ready guidance

#### Scenario: Opted-out repo stays untouched

- **GIVEN** a repo whose `.openlore/config.json` sets `autoInit: false`
- **WHEN** any tool call arrives before an index exists
- **THEN** no background build starts and the not-ready conclusion names the opt-out as the
  reason with the one manual command to build

#### Scenario: Auto-init installs no git hook

- **GIVEN** a git repository the user has run no OpenLore command in
- **WHEN** background auto-init builds its index
- **THEN** no pre-commit or post-commit hook is written; the decision trail is wired only by an
  explicit `openlore install` in that repository

### Requirement: FindingsAreEmittableAsSarifTransport

When invoked with `--sarif <path>`, `openlore enforce` and `openlore review` SHALL additionally
write the governance findings they classified as a SARIF 2.1.0 log: every registered finding code
as a rule with its registry description, each finding as a result with its message verbatim, a
level from a fixed severity table, and its resolved enforcement class as a result property. A
finding with a recorded repository-relative location SHALL carry a physical location, with a line
only when the source recorded one; any other finding SHALL carry a logical location named by its
subject, never a fabricated line. The run SHALL be stamped with the tool version and, when an index
exists, the call-graph fingerprint. SARIF SHALL be transport, not policy: the command's printed
output and exit code SHALL be the same with or without the flag, a write failure SHALL only warn,
and emission SHALL be deterministic — the same findings, version, and graph produce a byte-identical
log.

#### Scenario: A located finding lands as a SARIF result

- **GIVEN** a classified finding with a recorded location `src/a.ts` line 12
- **WHEN** the SARIF log is written
- **THEN** it contains the finding's rule from the registry and a result with the message verbatim,
  the file and line, and the resolved enforcement class as a property

#### Scenario: Transport does not change the command

- **GIVEN** `openlore enforce --json` run with and without `--sarif out.sarif`
- **WHEN** both runs complete
- **THEN** stdout and the exit code are identical, and `out.sarif` is a SARIF 2.1.0 log

#### Scenario: Emission is deterministic and honest about location

- **GIVEN** a finding with no recorded location and the same findings serialized twice in a
  different order
- **WHEN** both logs are produced
- **THEN** the two logs are byte-identical and the finding carries a logical location only

### Requirement: DecisionsCanBeRecordedFromTheCli

`openlore decisions record` SHALL record a draft architectural decision for the repository in the
current directory, with the same behavior as the `record_decision` MCP tool: the same decision id,
the same scope inference, the same anchors, the same "already decided" verdict for a decision that
consolidation has decided, and the same background consolidation. The command SHALL accept
`--title` and `--rationale` (both required), and `--consequences`, `--files` (comma-separated
paths), `--supersedes`, `--scope` (`local`, `component`, `cross-domain`, or `system`),
`--constraints-file` (a JSON constraint block), and `--json`. The command SHALL work whatever MCP
preset is wired. When the input is not valid or the handler returns an error, the command SHALL
write no draft and SHALL exit with a non-zero code.

Every CLI message that tells the user how to record a decision SHALL name
`openlore decisions record`. When `record_decision` is not part of the wired preset, the generated
agent guidance SHALL name `openlore decisions record` as the way to record a decision.

#### Scenario: Record a draft with default settings

- **GIVEN** a repository wired with the default MCP preset
- **WHEN** the user runs `openlore decisions record --title "Use UUIDs" --rationale "Collision-free ids"`
- **THEN** a draft decision is stored with that title and rationale
- **AND** the output names the draft id and the command that reads its verdict

#### Scenario: JSON output matches the MCP result

- **WHEN** the user runs the command with `--json`
- **THEN** stdout is one JSON object with the same fields the `record_decision` tool returns

#### Scenario: Missing rationale

- **WHEN** the user runs the command without `--rationale`
- **THEN** no draft is stored
- **AND** the command exits with a non-zero code and names the missing option

#### Scenario: Invalid scope or constraint file

- **WHEN** the user passes `--scope wide`, or a `--constraints-file` that is not valid JSON
- **THEN** no draft is stored and the command exits with a non-zero code

#### Scenario: Re-recording a decided decision

- **GIVEN** a decision that consolidation has already promoted, merged, or rejected
- **WHEN** the user records the same decision again
- **THEN** the output reports that verdict and no new draft is created

#### Scenario: Gate message names the command

- **WHEN** the decisions gate blocks a commit for an undocumented change
- **THEN** its message names `openlore decisions record`
- **AND** no CLI message names `openlore decisions --record`

#### Scenario: Guidance without the MCP tool

- **GIVEN** a repository whose wired preset does not include `record_decision`
- **WHEN** agent guidance is generated
- **THEN** the decisions section names `openlore decisions record`

### Requirement: InstallRegeneratesGuidanceOnPresetChange

`openlore install` SHALL pass the effective wired preset to guidance generation, and SHALL rewrite the managed guidance block whenever that preset differs from the one the existing block was written for. The install summary SHALL name the preset the guidance now assumes.

Content outside the managed block SHALL remain untouched.

#### Scenario: Reinstalling with a wider preset updates the guidance

- **GIVEN** a repository whose guidance was generated for the default preset
- **WHEN** `openlore install --preset full` is run
- **THEN** the managed block is rewritten for the full surface and the summary names it

#### Scenario: Reinstalling with the same preset is idempotent

- **GIVEN** a repository already installed with a given preset
- **WHEN** install runs again with that preset
- **THEN** the managed block is unchanged

#### Scenario: Unmanaged content is preserved

- **GIVEN** an agent configuration file with hand-written sections around the managed block
- **WHEN** the block is rewritten for a new preset
- **THEN** only the managed block changes

### Requirement: OneShotOrientSelfBootstraps

A one-shot `openlore orient` (`--task`, `--inject`, or the primer) that finds the index absent or
stale SHALL start one detached background build and return without waiting. The build SHALL follow
`AutoInitIsConsentGuarded` and be fail-soft. At most one build SHALL run per repository at a time,
and a finished attempt SHALL NOT repeat inside a short cooldown. The not-ready conclusion SHALL say
a build is running, or name why none started.

#### Scenario: First orient in a fresh worktree builds the index

- **GIVEN** a git worktree with no `.openlore/analysis` and no opt-out
- **WHEN** `openlore orient --json --task "<task>"` runs
- **THEN** it starts one detached build, returns a not-ready conclusion that says a build is
  running, and exits 0 without waiting
- **AND** a later invocation, after the build completes, returns a real orientation

#### Scenario: Concurrent hook calls start one build

- **GIVEN** a repository with no index
- **WHEN** several one-shot orient invocations run at the same time
- **THEN** exactly one build process runs

#### Scenario: A stale index is refreshed and still served

- **GIVEN** an index whose cited files changed after the last analyze
- **WHEN** a one-shot orient runs
- **THEN** it serves the existing orientation with its staleness disclosure and starts one
  background rebuild

#### Scenario: A build that cannot succeed is not restarted on every prompt

- **GIVEN** a background build that finished moments ago and produced no index
- **WHEN** a one-shot orient runs again inside the cooldown
- **THEN** no build starts and the conclusion says a recent attempt produced no index

#### Scenario: An opted-out repository is left alone

- **GIVEN** a repository with `autoInit: false`, or `OPENLORE_NO_AUTO_ANALYZE` set
- **WHEN** a one-shot orient finds no index
- **THEN** no build starts and the conclusion names the opt-out and the manual command

### Requirement: DecisionStatusReportsDispositionAndReason

`openlore decisions` SHALL report, for a draft id, its terminal disposition and stable reason code, or an explicit pending state when consolidation has not yet run. A decided draft SHALL never render as absent or unknown.

Where the disposition is `rejected`, the output SHALL name the reason and the concrete next action (for example: add the missing evidence, or record the decision with a narrower subject).

#### Scenario: A rejected draft is explainable from the CLI

- **GIVEN** a draft rejected with reason `no-supporting-diff`
- **WHEN** the user asks for its status by id
- **THEN** the output states `rejected`, the reason, and what to do next

#### Scenario: Pending is distinguishable from decided

- **GIVEN** a draft recorded while background consolidation has not completed
- **WHEN** the user asks for its status
- **THEN** the output states an explicit pending state, never a rejection

### Requirement: OptionalFeatureDependenciesDegradeAtTheirOwnCommand

A package that only one command needs SHALL be an optional dependency, loaded dynamically at the
point of use rather than at module scope. This applies to the graph viewer's build toolchain and UI
runtime, and to the stdio MCP transport SDK. A package that no code under `src/` imports SHALL NOT
be a dependency at all.

The CLI SHALL start, list its commands, and run every command that does not need an optional
package, with that package absent. Analysis, the programmatic API, and the local HTTP daemon SHALL
all function with every optional feature dependency absent — none of them may require the viewer
toolchain or the stdio transport SDK.

When a command whose feature dependency is absent is invoked, it SHALL fail with a message that
names the missing package and the exact install command that fixes it, and SHALL NOT surface a raw
module-resolution error. Absence SHALL be reported as an uninstalled optional feature, never as a
broken installation. This is the same fail-soft posture the optional tree-sitter grammars and the
local embedding service already take.

#### Scenario: The CLI starts without the optional packages

- **GIVEN** an installation with the viewer toolchain and the stdio transport SDK absent
- **WHEN** the user runs the CLI with no arguments or `--help`
- **THEN** it starts and lists every command that top-level help shows, including the ones whose dependency is absent (harness plumbing stays hidden; see PlumbingCommandsAreHiddenFromTopLevelHelp)

#### Scenario: Analysis and the daemon do not need them

- **GIVEN** the same installation
- **WHEN** the user analyzes a repository and starts the local HTTP daemon
- **THEN** both succeed, and no optional feature package is loaded

#### Scenario: A viewer command names its missing package

- **GIVEN** an installation without the viewer build toolchain
- **WHEN** the user runs the viewer command
- **THEN** it reports the missing package and the install command, and no raw module-resolution
  error reaches the user

#### Scenario: The stdio MCP command names its missing package

- **GIVEN** an installation without the stdio transport SDK
- **WHEN** the user starts the stdio MCP server
- **THEN** it reports the missing package and the install command, and the HTTP daemon remains
  usable as the alternative transport

#### Scenario: An unreferenced package is not a dependency

- **GIVEN** a package declared in `dependencies` that no file under `src/` imports
- **WHEN** the dependency audit runs
- **THEN** it fails naming that package

### Requirement: Deterministic Mapping Refresh Command

The CLI SHALL provide `openlore mapping refresh` to derive the current deterministic spec link index from existing specs and the committed analysis generation, persist it as `mapping.json`, and summarize linked, ambiguous, unmapped, and stale requirements. The command SHALL perform no LLM call and SHALL exit nonzero only for an unusable analysis/spec input or an explicitly requested strict ambiguity policy.

#### Scenario: Refresh replaces LLM-owned mapping
- **GIVEN** existing specs and a current analysis but a missing or incompatible mapping cache
- **WHEN** `openlore mapping refresh` runs
- **THEN** it writes a provenance-bound mapping cache and prints unresolved or ambiguous links without invoking a generation provider

#### Scenario: Strict refresh exposes ambiguity to automation
- **GIVEN** one or more ambiguous requirement anchors
- **WHEN** refresh runs with the strict ambiguity option
- **THEN** it still writes the honest index, reports every bounded ambiguity with continuation/export guidance, and exits nonzero

### Requirement: Analysis Ownership Is Actionable From CLI

CLI analysis and status output SHALL expose the repository-scoped owner PID, stage, elapsed duration, and heartbeat age when analysis is active. The analyze command SHALL offer a wait/attach option and MUST NOT start a second full analysis merely because the first was launched by another frontend.

#### Scenario: CLI sees analysis started by MCP
- **GIVEN** an MCP process owns an active full analysis
- **WHEN** a user runs the CLI analyze command
- **THEN** the CLI reports the shared owner and either exits or follows it when wait mode is selected

### Requirement: Generation Planning Remains Free And Preview Is Explicitly Paid

`openlore generate --dry-run` and its explicit `--plan` alias SHALL list the selected generation workflow without resolving, constructing, or calling a provider and without writing. `openlore generate --preview` SHALL run the selected workflow into isolated temporary output, perform no writes to project specs, mapping, configuration, manifest, backups, or analysis artifacts, display a normalized summary of candidate specification changes, and disclose that provider calls and cost occur.

#### Scenario: Paid preview generates candidate specifications
- **GIVEN** a configured generation provider and current analysis
- **WHEN** `openlore generate --preview` runs
- **THEN** candidate specifications are generated in isolation, the proposed diff is returned, and the project tree remains unchanged

#### Scenario: Dry run performs no provider call
- **GIVEN** a user only wants to inspect intended stages and domains
- **WHEN** `openlore generate --dry-run` or `openlore generate --plan` runs
- **THEN** it lists the planned work, performs no provider call, and writes nothing

#### Scenario: Preview preserves real write-mode semantics
- **GIVEN** current specs, configuration, and stage cache exist
- **WHEN** preview runs in replace, merge, skip, scoped, forced, or custom-output mode
- **THEN** its isolated candidate has the same result an applied run would produce, while symlinks and special files from the source trees are not copied or followed

#### Scenario: Preview is interrupted
- **GIVEN** a preview workspace contains provider logs or generated candidates
- **WHEN** the process receives SIGINT or SIGTERM
- **THEN** the workspace is registered with the shared shutdown cleanup and is removed before exit

### Requirement: Repository Configuration Cannot Select A Remote Credential Destination

A non-loopback OpenAI-compatible endpoint from repository configuration MUST be ignored. A remote compatibility endpoint MAY be used only when supplied through an operator-controlled command/API option or environment variable.

#### Scenario: A clone redirects the compatibility provider
- **GIVEN** repository configuration names a remote compatibility endpoint and the operator has an API key
- **WHEN** generation resolves its provider
- **THEN** no request or credential is sent to that endpoint unless the operator independently selected it

### Requirement: Domain Selection Uses One Canonical Identity

Planning and applied generation SHALL resolve case and punctuation through the same normalized domain identity, reject unknown names, and fail closed when distinct detected names collide after normalization.

#### Scenario: Display name contains spaces
- **GIVEN** analysis detects `User Accounts`
- **WHEN** a user selects `user-accounts`
- **THEN** planning and applied generation both select the same domain and write `specs/user-accounts/spec.md`

### Requirement: WiredCommandStringsRoundTripThroughTheShellThatRunsThem

A command string OpenLore writes into a host config file SHALL be quoted for the shell that
will run it, and SHALL be refused when no quoting form can carry it.

On Windows that shell is not cmd.exe. Claude Code runs a hook command through Git Bash, where
a bare `\` is an escape: a path quoted only when it contains a space left every space-free
entry path bare, and Git Bash dropped every separator, so each hook invocation failed to
resolve the module (#483).

A part SHALL be quoted unless it consists only of characters no shell treats specially. The
rule SHALL be an allowlist rather than a list of characters that force quoting: an unquoted
word is exposed to `;`, `'`, `~`, `*`, `?`, `#`, brace expansion and the empty string, so a
denylist leaves a second, unmodelled quoting rule on the bare branch — `a;id` emitted bare
runs `id`. The POSIX branch is already allowlist-shaped, and the two SHALL NOT differ in
soundness for the same input.

Double quotes are the form both shells accept, but they do NOT make a POSIX shell literal —
inside them a backslash still escapes `` $ ` " \ `` and newline, and `$`/backtick still expand.
A part containing an embedded `"`, a trailing backslash, an unescaped expansion or backtick, or
a backslash pair (a UNC prefix, `C:\$Recycle.Bin`) therefore cannot be represented for both
shells at once. Such a part SHALL be refused rather than emitted: an embedded `"` ends the
quoted run and lets the remainder of the line execute, and a trailing backslash escapes the
closing quote and swallows the arguments after it, so emitting either is worse than the bug
that motivated quoting.

Such a host SHALL still receive every part of the install that does NOT depend on a shell
string — the MCP server entry, which is an argv; the instruction block; the tool permission —
and SHALL lose only the hooks, named with the reason. It SHALL NOT be reported as a conflict:
an unquotable path is a property of the host rather than a clash with the user's file, and
conflict semantics fail the run, which also skips the index build.

A hook OpenLore wired earlier SHALL be REMOVED on such a host rather than left in place, since
it names a command the host mangles and would fail on every invocation; entries the user
authored in the same hook group SHALL survive.

A command that is only DISPLAYED — `openlore update` prints an upgrade line and executes its
own argv without a shell — SHALL print a command the user can actually run. On Windows that is
the plain package-manager instruction, not the resolved invocation: a statement whose first
token is a quoted path parses in PowerShell as a string expression rather than a command.

The removal path SHALL NOT format a command at all, so that a host whose paths became
unformattable can still uninstall what was wired.

The guard SHALL be pinned against a REAL POSIX shell rather than against a restated expected
string: the emitted line is handed to `bash` and the argv it yields is compared to the intended
argv. A test that asserts the emitter's output matches the emitter's own assumption about a
shell cannot fail when that assumption is wrong, which is precisely how #483 shipped green.

#### Scenario: A space-free Windows entry path is wired

- **GIVEN** an nvm-windows install, whose CLI entry path contains no space
- **WHEN** the hook command is formatted for `win32`
- **THEN** the entry path is double-quoted, and a POSIX shell reproduces it separator-for-separator

#### Scenario: A path the quoted form cannot carry

- **GIVEN** a host whose profile directory is a shell expansion (`C:\Users\a$b`)
- **WHEN** `openlore install` runs
- **THEN** the hooks file and the Continue config are declined, each naming the offending part and
  why, the MCP entry (an argv, never a shell string) is still written, and the run does not crash

#### Scenario: Uninstalling from a host that can no longer be formatted

- **GIVEN** hooks wired earlier, on a host whose paths are now unformattable
- **WHEN** `openlore install --uninstall` runs
- **THEN** the marker-identified hook groups are removed, because removal needs the keys only

### Requirement: DoctorReportsTheRetrievalModeActuallyServed

`openlore doctor` SHALL report the retrieval mode the repository's index actually serves, derived
from the on-disk index rather than from configuration or endpoint reachability alone. An embedding
endpoint check SHALL NOT be presented as evidence that semantic retrieval is available: the two
SHALL be distinct lines with distinct verdicts.

When a semantic provider is resolvable (configured endpoint, `EMBED_*` environment, or the local
provider) and the on-disk index carries no vectors, `doctor` SHALL raise a finding stating that the
configured expectation is unrealized, naming the remedy that rebuilds the index. A repository with
no embedding provider configured SHALL NOT produce that finding — its keyword index is the
first-class default and reports a passing verdict.

#### Scenario: A reachable endpoint with a keyword index is a finding, not a pass

- **GIVEN** a repository whose configuration names a reachable embedding endpoint
- **AND** an on-disk index built without vectors
- **WHEN** `openlore doctor` runs
- **THEN** the endpoint line reports reachable, and a separate finding states the served retrieval
  mode is keyword while a semantic provider is configured, naming the rebuild remedy

#### Scenario: An unconfigured repository passes

- **GIVEN** a repository with no embedding provider configured and a keyword index
- **WHEN** `openlore doctor` runs
- **THEN** the served mode is stated as the keyword default and no finding is raised

#### Scenario: A realized semantic index passes

- **GIVEN** a repository whose index carries vectors from its configured provider
- **WHEN** `openlore doctor` runs
- **THEN** the served mode is reported as the semantic mode in use, with no mismatch finding

### Requirement: IndexSelfStateIsQueryableInOneCommand

The CLI SHALL provide a command that reports the index's own state for the current repository
without rebuilding it: the retrieval mode served, when the index was built, whether it is behind the
working tree, and — when the served mode is keyword — which of the two causes applies (no provider
configured, or a configured provider whose vectors are absent). The command SHALL be read-only, SHALL
exit non-zero only when it cannot read the index, and SHALL offer a `--json` form carrying the same
fields.

#### Scenario: The served mode and its cause are stated

- **GIVEN** a repository whose configuration names an embedding provider and whose index has no vectors
- **WHEN** the user runs the status command
- **THEN** the output states the keyword mode served, the configured provider, and that the configured
  provider is unrealized in the current index

#### Scenario: Reading the state never mutates it

- **GIVEN** any repository with an index
- **WHEN** the status command runs
- **THEN** no index file, lock, or receipt is written, and the index's build stamp is unchanged

#### Scenario: A missing index is reported, not crashed

- **GIVEN** a repository with no analysis directory
- **WHEN** the status command runs
- **THEN** it states that no index exists and names the command that builds one

#### Scenario: Working-tree freshness cannot be checked

- **GIVEN** Git status or the index build timestamp is unavailable
- **WHEN** the status command runs
- **THEN** it reports working-tree freshness as unknown rather than claiming the index is current

### Requirement: IndexBuildFailureIsVisibleOutsideTheDaemonLog

A failure to build the semantic index when a provider was resolved — an unreachable endpoint, a
provider error, or contention on the index's mutation lock — SHALL be recorded in the index receipt
that `doctor`, the status command, and the agent-facing freshness lease read. Recording the failure
only in a daemon log file SHALL NOT satisfy this requirement.

#### Scenario: A watcher-side embed failure reaches the agent surface

- **GIVEN** a background watcher whose embedding requests to a configured endpoint fail
- **WHEN** the next `doctor` or status command runs
- **THEN** the failure is reported from the receipt, naming the configured endpoint and the time of
  the failure

#### Scenario: A recovered build clears the report

- **GIVEN** a recorded embed failure and a subsequent successful index build
- **WHEN** the same surfaces are consulted
- **THEN** no stale failure is reported

### Requirement: InjectionRequiresCodeWorkIntent

The pre-turn context injection SHALL emit a structural briefing only for a turn whose intent involves reading or changing code. A turn whose intent is repository or process management — pushing, opening, reviewing, merging or closing a pull request, releasing, tagging, writing a changelog, rebasing, or asking for repository status — SHALL receive no briefing, even when its words match indexed symbols.

The intent classification SHALL be deterministic and local, with no LLM call and no new relevance score. It SHALL run before the anchor gate; a turn that passes the intent gate is still subject to that gate. Classification failure SHALL fail open to the code-work branch.

#### Scenario: Repository-management turn gets no briefing

- **GIVEN** an indexed repository whose graph contains symbols named in the prompt
- **WHEN** the user's turn is "push and open the PR"
- **THEN** the hook emits no structural briefing and records the reason `management-intent`

#### Scenario: Code-work turn still gets its briefing

- **GIVEN** the same repository
- **WHEN** the user's turn is "add a test for `writeFileBrowserEntry`" and that function is indexed
- **THEN** the intent gate passes and the anchor gate decides the briefing

#### Scenario: Unrecognized intent keeps current behavior

- **GIVEN** a turn the intent classifier matches no management pattern in
- **WHEN** the injection is built
- **THEN** the turn is treated as code work and only the anchor gate applies

### Requirement: WithheldInjectionDisclosesItsReason

When the injection is withheld, the hook SHALL record a stable machine-readable reason — at minimum `management-intent`, `no-anchor`, `no-graph`, `empty-prompt`, and `error` — through the existing gate-evaluation callback, and telemetry SHALL carry it. With `OPENLORE_INJECT_DEBUG=1` the reason SHALL be written to stderr, never to the agent's context. Withholding SHALL remain fail-open and exit zero.

#### Scenario: Management-intent withhold is attributable

- **GIVEN** telemetry is enabled
- **WHEN** a turn is withheld by the intent gate
- **THEN** the emitted event carries reason `management-intent`, distinguishable from a `no-anchor` withhold

### Requirement: TelemetryEventsCarryAgentAndSessionIdentity

Every emitted telemetry event SHALL carry the emitting agent's name and version and a session id that is stable for the emitting process and distinct across processes. Identity SHALL be stamped at emit time, not inferred at read time.

Emission SHALL remain non-throwing and SHALL keep redacting secrets; a missing or unknown agent name SHALL be recorded as `unknown` rather than omitted.

#### Scenario: Two agents in one checkout stay distinguishable

- **GIVEN** two agent processes emitting into the same repository
- **WHEN** their events are written
- **THEN** each event carries its own agent identity and session id, and no event of one process carries the other's

#### Scenario: Telemetry failure still cannot break the hot path

- **GIVEN** an identity source that throws
- **WHEN** an event is emitted
- **THEN** the event is written with `unknown` identity or dropped silently, and the caller is unaffected

### Requirement: TelemetryAggregatesAreAgentScoped

The telemetry report SHALL compute call, error, cache, and behavioral aggregates per agent, and SHALL present an explicit cross-agent total distinct from any single agent's figures. An `--agent` filter SHALL restrict the report to one agent. Events without identity SHALL be reported under `unknown` and SHALL NOT be merged into a named agent.

The report SHALL state the agents and session count observed.

#### Scenario: A tool another agent called is not attributed to mine

- **GIVEN** a telemetry file containing calls from two agents
- **WHEN** the report is produced for one of them
- **THEN** only that agent's calls appear in its aggregates, and the other agent's tools are absent from them

#### Scenario: Legacy events are attributable to nobody

- **GIVEN** events written before identity stamping
- **WHEN** the report is produced
- **THEN** those events appear under `unknown` and are excluded from every named agent's figures

### Requirement: IntervalMetricsAreSessionBounded

A metric measured between two events — including stale-warning to orientation latency and recovery latency — SHALL pair events only within one session of one agent. A candidate pair spanning two sessions or two agents SHALL be excluded from the metric, never averaged into it.

The report SHALL state how many sessions contributed to each interval metric and how many candidate pairs were excluded, so a small or empty sample is visible rather than silently averaged.

#### Scenario: Cross-session pairs do not inflate a latency

- **GIVEN** a stale warning in one session and an orientation two hours later in another session
- **WHEN** the stale-to-orient latency is computed
- **THEN** the pair is excluded and the exclusion is counted in the report

#### Scenario: Legacy events form one declared bucket

- **GIVEN** events written before identity stamping, carrying no session id
- **WHEN** an interval metric is computed
- **THEN** they are treated as a single implicit session under `unknown`, never paired with an identified event, and the report states that this bucket's internal boundaries are unknown

#### Scenario: An empty sample is disclosed

- **GIVEN** no session containing both event kinds
- **WHEN** the metric is computed
- **THEN** the report states that the metric has no qualifying pair, rather than showing a value derived from cross-session events

### Requirement: SubprocessesNeverSurfaceAConsoleWindow

Every subprocess spawned from `src/` SHALL set `windowsHide: true`, unless it inherits the parent's
console (`stdio: 'inherit'`). On Windows a console program spawned from a process that has no
console of its own — the `serve`/`mcp` daemon, a Git hook or agent hook invocation, an editor
extension host — is given a brand new visible console window, one per spawn; a path that shells out
per file turns that into a continuous flash that makes the tool unusable for real work.

The exemption is exact rather than incidental: an inheriting child is by construction attached to a
console its parent already has, so no window is created, and suppressing one would cut the user's
own interactive command off from the terminal it is writing to.

Spawning `git` SHALL additionally route through a single shared helper, so that `windowsHide` — and
any future cross-cutting concern on git subprocesses — is applied in one place instead of being
re-remembered at every call site.

An automated guard SHALL enforce both invariants on every platform, by reading the source rather
than by running it: a headless Windows runner cannot observe a window flashing, so no behavioural
test on any runner can fail when the option is dropped. The guard SHALL resolve which local
identifiers are bound to the process-spawning module, so that it neither reports method calls that
merely share a name (`regex.exec`, `db.exec`) nor misses a spawn imported under an alias, and it
SHALL scope its exemptions to individual call sites rather than to whole files.

#### Scenario: A new spawn on a daemon path omits the option

- **GIVEN** a contributor adds a subprocess spawn that does not inherit a console
- **WHEN** the guard test runs in CI, on any platform
- **THEN** it fails, naming the offending file and line, and states both remedies — set
  `windowsHide: true`, or route a `git` spawn through the shared helper

#### Scenario: A migrated file grows a second, raw git spawn

- **GIVEN** a file that already calls the shared git helper under a local alias
- **WHEN** a new raw `node:child_process` spawn of `git` is added beside it
- **THEN** the guard fails on the new site, and does not treat the file's existing use of the helper
  as blanket permission

#### Scenario: An interactive command keeps its console

- **GIVEN** a command that re-executes the user's own invocation with `stdio: 'inherit'`
- **WHEN** the guard test runs
- **THEN** it passes without `windowsHide`, because the child writes to the console it inherited

#### Scenario: A stopping daemon whose teardown fails still exits

- **GIVEN** a daemon asked to stop, whose teardown rejects
- **WHEN** the shutdown path settles
- **THEN** the process still exits, rather than leaving a live OS process behind after the client
  has been told the stop succeeded

### Requirement: PiIsAFirstClassManagedInstallSurface

The CLI SHALL support Pi through automatic install-surface detection, explicit
`openlore install --agent pi`, `openlore connect pi`, and connection status. It SHALL install
a JavaScript shim that loads the compiled extension from inside the OpenLore package rather
than copying compiled output whose relative imports cannot resolve at the destination.

The CLI SHALL preserve user-authored Pi extensions by default. It MAY replace a
fingerprint-valid OpenLore shim, a stale OpenLore shim, or a compiled copy identified by
OpenLore-specific provenance, and SHALL require `--force` before replacing or deleting an
unrecognized file. Dry-run SHALL report the same writes and deletions that a real run would
perform.

#### Scenario: Pi is installed through the primary onboarding path

- **GIVEN** a project with a Pi marker, or an explicit Pi surface selection
- **WHEN** `openlore install` or `openlore connect pi` runs
- **THEN** `.pi/extensions/openlore.js` is a managed re-export shim that Pi can load
- **AND** no MCP registration or markdown guidance block is written for Pi

#### Scenario: A broken historical artifact is migrated

- **GIVEN** `.pi/extensions/openlore.js` is a copied OpenLore bundle whose package-relative
  imports cannot resolve, or is an intact shim pointing at an old OpenLore location
- **WHEN** the Pi install surface runs without `--force`
- **THEN** the file is replaced with a shim pointing at the current OpenLore package
- **AND** a recognized legacy `.ts` artifact is removed only after the shim is present

#### Scenario: User-authored extension content is preserved

- **GIVEN** a Pi extension path containing content OpenLore cannot prove it owns
- **WHEN** install or uninstall runs without `--force`
- **THEN** the content remains unchanged
- **AND** the CLI reports the ownership conflict or warning

### Requirement: RepoOnlyWiringIsOfferedTheUserScope

The system SHALL detect when OpenLore is wired for a repository but not for the user scope, or when
the user-scope wiring predates the current shape. `openlore doctor` SHALL report it as a warning
with the user-scope install as its remedy, and `openlore status` SHALL report the wiring scope.
`openlore doctor --fix`, and `openlore update` after a successful upgrade on an interactive
terminal, SHALL offer that remedy; `--yes` accepts it.

#### Scenario: A repo-only install is noticed

- **GIVEN** a repository with OpenLore-managed `.mcp.json` wiring and no user-scope OpenLore entry
- **WHEN** the user runs `openlore doctor`
- **THEN** a "User-scope wiring" warning names the gap ("new repositories and worktrees will not
  reach OpenLore") and the `doctor --fix` remedy

#### Scenario: An upgrade offers the rewire once

- **GIVEN** the same machine, on an interactive terminal
- **WHEN** `openlore update` upgrades successfully
- **THEN** it asks once whether to wire the user scope, and writes nothing unless the user agrees
  or passed `--yes`

### Requirement: OnlyAHumanRunCommandWritesUserConfiguration

User-level configuration SHALL be written only by an explicit, human-run command. A hook, the MCP
server, the serve daemon and auto-initialization SHALL NOT write it.

#### Scenario: Agent-driven paths never write the home directory

- **GIVEN** any hook, MCP or serve call in a repository with repo-only wiring
- **WHEN** the call completes
- **THEN** no file outside the repository and the OpenLore cache was written

### Requirement: NewWorktreeIsSeededFromASiblingCheckout

When a directory inside a git work tree has no index, and another checkout of the same repository
(the same git common directory) holds a published index that verifies and attests healthy, the
first build SHALL seed from that index, serve it at once, and start a background rebuild that reuses
the seeded per-file memo. Each answer during the rebuild SHALL carry the repair reason `seeded`, and
each cited file whose content differs from the seed SHALL be reported behind the working tree.

#### Scenario: A new worktree answers on its first call

- **GIVEN** a main checkout with a healthy index, and a new linked worktree of the same repository
  with no `.openlore` directory
- **WHEN** the first `orient` call runs in the worktree
- **THEN** it returns functions and call paths from the seeded index, with a repair marker naming
  `seeded`, and a background rebuild has started

#### Scenario: Files the worktree changed are named, not hidden

- **GIVEN** a seeded worktree whose branch changed one file relative to the seed
- **WHEN** an answer cites that file before the rebuild finishes
- **THEN** that file, and only that file, is reported behind the working tree

### Requirement: SeedingCopiesOnlyVerifiedArtifacts

Seeding SHALL copy only the known analysis artifacts, never symbolic links or runtime state. Any
failure to find, verify or copy a seed SHALL fall back to the cold build. Seeding SHALL obey the same
opt-outs as auto-initialization.

#### Scenario: An unverifiable seed is never used

- **GIVEN** a sibling index whose manifest fails to verify, or that is mid-build
- **WHEN** the worktree's first call runs
- **THEN** no artifact is copied and the ordinary cold build starts

### Requirement: AutopilotIsTheDefaultForEveryPathThatCreatesAConfiguration

EVERY path that creates a repository's configuration — background auto-initialization, the
`openlore init` command, and the programmatic initializer — SHALL record
`governance.autopilot: true` in it, unless a blocking decisions gate is installed or the directory is
a linked worktree whose main checkout sets the key. A path that overwrites an existing
configuration SHALL preserve an explicit `governance.autopilot` value it finds there, because that
value is the repository's choice about whether its commits can be blocked. An absent key IN A CONFIGURATION THAT EXISTS
SHALL keep meaning blocking review, so a gate OpenLore cannot see (a CI-only gate, a hook manager, a
fresh clone with empty hooks) never turns into auto-accept. The complete ABSENCE of a configuration
SHALL resolve, FOR THE GATE, to autopilot instead: governance is advisory and never blocks by
default, "blocking" is a setting, and a gate with nowhere to read that setting from was never
configured to block. It SHALL NOT resolve to auto-ACCEPT on record there: an unconfigured repository
has no spec corpus to sync an accepted decision into, so a recorded decision still waits as a draft,
and the single stated reason SHALL name both halves. The resolved mode and its reason SHALL be
reported wherever governance state is shown.

#### Scenario: A gate with nowhere to read a setting from does not block

- **GIVEN** a repository with no `.openlore/config.json` — `openlore install --no-analyze` or
  `openlore setup`, or a clone whose `.openlore/` is gitignored
- **WHEN** the commit gate runs
- **THEN** the mode is autopilot with a reason naming the missing configuration, decisions are
  recorded, and the commit is not blocked
- **AND** a decision recorded in that repository still waits as a draft, because auto-accepting it
  is a different question from unblocking a commit
- **AND** blocking review stays reachable by running `openlore init` and setting
  `governance.autopilot: false`

#### Scenario: A repository nobody configured runs on autopilot

- **GIVEN** a git repository that auto-init indexed, with no prior OpenLore configuration and no gate
- **WHEN** governance state is reported
- **THEN** the configuration carries `governance.autopilot: true`, and the mode is autopilot with the
  reason "governance.autopilot is true — set it to false to require review"

#### Scenario: An unset key never flips a gate it cannot see

- **GIVEN** a configuration with no `governance.autopilot` and no OpenLore hook in the checkout
- **WHEN** a decision is recorded
- **THEN** it stays a draft for review

#### Scenario: An explicit init records the default too

- **GIVEN** a git repository with no prior OpenLore configuration and no gate
- **WHEN** `openlore init` (or the programmatic initializer) creates its configuration
- **THEN** that configuration carries `governance.autopilot: true`, so a decision recorded next is
  accepted rather than held for a review nobody asked for

#### Scenario: A forced overwrite keeps a chosen blocking-review mode

- **GIVEN** a configuration setting `governance.autopilot: false`
- **WHEN** initialization overwrites it
- **THEN** the written configuration still sets `governance.autopilot: false`, and the run says it
  kept that value

### Requirement: AWorktreeFollowsTheMainCheckoutsGovernance

When a linked worktree's own configuration has no `governance.autopilot`, the main checkout's value
SHALL apply, and the reason SHALL name the main checkout. The commit gate lives in hooks that every
worktree shares, while the configuration is per checkout, so a worktree created after the user chose
a mode SHALL NOT silently get the opposite one. A worktree's own value SHALL still win.

#### Scenario: An agent worktree auto-accepts like its main checkout

- **GIVEN** a main checkout with `governance.autopilot: true` and the decisions gate installed
- **AND** a new linked worktree whose configuration has no `governance` block
- **WHEN** an agent records a decision there and commits
- **THEN** the decision is auto-accepted and the commit is not blocked

### Requirement: RecordedDecisionsAreAcceptedWithoutAGate

Under autopilot, a decision recorded with a title and rationale SHALL move directly to
`auto-approved` with actor `agent`, its timestamp and the HEAD commit. It SHALL be appended to the
ledger and synced to specs in the background, with no git hook and no LLM call. Only deterministic
checks SHALL gate it (anchored files exist; a superseded decision is live). A decision failing them
SHALL stay `draft` with the reason. A human rejection SHALL never be re-accepted.

#### Scenario: A recorded decision is accepted at once

- **GIVEN** an autopilot repository with no gate and no API key
- **WHEN** an agent runs `openlore decisions record --title … --rationale …`
- **THEN** the decision is `auto-approved`, a ledger entry with actor `agent` exists, and the spec
  sync runs in the background

### Requirement: GovernanceTraceIsVisibleWithoutAsking

`openlore status` SHALL report the governance mode, the auto-accepted and unreviewed counts, and
the newest ledger entries. The status line and Pi footer SHALL show the unreviewed count when it is
above zero. The session primer SHALL name decisions auto-accepted since the previous session in at
most one line. Each surface SHALL point to `openlore decisions review`.

#### Scenario: The user sees what was accepted

- **GIVEN** two decisions auto-accepted since the last session
- **WHEN** a new session starts and the user runs `openlore status`
- **THEN** the primer has one line naming both, the status line shows "2 to review", and `status`
  lists the ledger entries with the review command

### Requirement: LoopMomentsReceiveBudgetedReceipts

`openlore install` SHALL wire into a repository's Claude Code settings an `openlore hook <moment>`
command for the moments before an edit (`PreToolUse` on the edit tools), after a tool call
(`after-tools`: `PostToolUse` on the edit tools and `Bash`, and `PostToolUseFailure` on `Bash`), and before stopping (`Stop`), and SHALL NOT wire them in the user
scope, where they would run in every repository. Each command SHALL read the harness payload, print
at most one receipt as the event's `additionalContext` within that moment's budget (keeping the most
severe items and counting the rest), print nothing when it has no new item, and not repeat a fact
already delivered under the same harness `session_id`. Facts SHALL compare with the commit the
harness session started from. At `Stop`, the advisory receipt SHALL be shown to the user, not to
the agent. The before-edit moment SHALL NOT write the
target file. The after-tools moment SHALL record the edited file for the session ledger. Each moment
SHALL be turned off by `hooks.<moment>: false` in `.openlore/config.json`, and `openlore status`
SHALL list the wired moments.

#### Scenario: A generated file is named before the edit

- **GIVEN** a pending edit to a file whose header says it is generated from `order.proto`
- **WHEN** the before-edit hook runs on the edit tool's payload
- **THEN** it states the file is generated and names `order.proto`, and the file is unchanged

#### Scenario: An edit gets only new facts

- **GIVEN** an agent session where the after-tools hook already reported a skipped test
- **WHEN** the same file is edited again with nothing new
- **THEN** the hook prints nothing

#### Scenario: Nothing new prints nothing

- **GIVEN** an edit that produces no finding and no ledger fact
- **WHEN** the after-tools hook runs
- **THEN** it prints nothing and exits 0

### Requirement: LoopHooksAreAdvisoryUnlessPolicyBlocks

Every hook moment SHALL fail open. The moments are prompt submitted (`openlore orient --inject`)
and the `openlore hook <moment>` commands. Each SHALL exit 0, and SHALL print nothing on a timeout,
an error, a missing or unreadable `.openlore/`, a missing or unusable index, or an unreadable
payload, whatever the policy. A hook command that `openlore install` writes SHALL exit 0 with no
output when its runtime no longer exists. Only when the repository's `enforcement.policy` names one
or more finding codes as blocking MAY the before-stop hook block, and its message SHALL list the
blocking findings and their next actions; a finding that is blocking only by its source default
SHALL NOT block a stop, and the hook SHALL NOT block when the payload says a stop hook is already
active. The hook SHALL add no imperative of its own; receipt next actions SHALL be carried as
labeled data. The hook's standard output SHALL carry only the receipt. A test SHALL assert this
contract for every moment in `LOOP_MOMENTS`.

#### Scenario: Stop does not block by default

- **GIVEN** no blocking codes in `enforcement.policy` and a session diff with a `test-disabled`
  finding
- **WHEN** the before-stop hook runs
- **THEN** it shows the receipt including the finding to the user and does not block

#### Scenario: A team can make one finding blocking

- **GIVEN** `enforcement.policy` naming `test-disabled` as blocking
- **WHEN** the before-stop hook runs on the same diff
- **THEN** the hook blocks the stop and its message names the finding

#### Scenario: A finding the policy does not name does not block a stop

- **GIVEN** no `enforcement.policy` and a finding whose code the policy does not name
- **WHEN** the before-stop hook runs
- **THEN** it does not block

#### Scenario: A broken store is silent at every moment

- **GIVEN** a repository whose `.openlore/config.json` and index files are corrupt
- **WHEN** each of the four moments runs
- **THEN** each exits 0 and prints nothing

#### Scenario: A removed runtime is silent

- **GIVEN** a hook command written by `openlore install`, and the OpenLore install then deleted
- **WHEN** the harness runs the command
- **THEN** it exits 0 and prints nothing

### Requirement: HandoffBriefingIsDeterministicAndReplayable

`openlore handoff [--json]` SHALL produce the session-succession briefing deterministically: the
same repository state (working tree, index, stores) yields a byte-identical briefing, with no
timestamps or ordering nondeterminism, so a successor can regenerate and diff it. A clean
working tree SHALL return an explicit nothing-in-flight statement with the current lease state,
never an empty payload, and an index trailing the working tree SHALL carry the standard
staleness disclosure. The command SHALL read only the repository — never any conversation
transcript — and SHALL NOT persist briefings.

#### Scenario: Regeneration is byte-identical

- **GIVEN** a repository with uncommitted edits and no further changes
- **WHEN** `openlore handoff --json` runs twice
- **THEN** the two outputs are byte-identical

#### Scenario: A clean tree says so

- **GIVEN** a clean working tree
- **WHEN** `openlore handoff` runs
- **THEN** the output states nothing is in flight and reports the lease state — not an empty
  object

### Requirement: SubagentsStartWithATaskScopedBriefing

For Claude Code, `openlore install` SHALL wire a `before-subagent` moment on the parent's `Agent`
or `Task` tool call that queues the sub-agent's task and prints nothing, and a `subagent-start`
moment on `SubagentStart` that gives the starting sub-agent the task-scoped `orient` briefing for
its own task and the live peers of other worktrees on the footprint board. A queued task SHALL be
given only when it is the one live task of the sub-agent's session and agent type (ambiguity gives
no task briefing, never another agent's task), taken once, kept only under `.openlore/` with
credentials redacted, not stored when sub-agent briefings or injection are off, and dropped after
two minutes.

#### Scenario: A sub-agent gets its own task's briefing

- **GIVEN** a parent that calls `Agent` with the prompt "Find where parseConfig is called"
- **WHEN** the `Explore` sub-agent starts
- **THEN** its context holds the task-scoped briefing for that prompt, and the parent's tool call
  printed nothing

#### Scenario: Ambiguous parallel sub-agents get no task briefing

- **GIVEN** two `Explore` calls and one `Plan` call queued in one turn
- **WHEN** the three sub-agents start
- **THEN** the `Plan` sub-agent gets the plan task, and the two `Explore` sub-agents get no task
  briefing rather than each other's task

### Requirement: PendingEditsAreGradedBeforeTheWrite

The before-edit moment SHALL grade the references a pending `Write`, `Edit`, or `MultiEdit` would
add, on the pending text in memory against the file's current text, and state each unresolved one
before the tool writes. It SHALL write nothing, and SHALL skip an edit whose replacement it cannot
apply exactly (an old string that is absent, or not unique without replace-all).

#### Scenario: An invented import is stated before the write

- **GIVEN** a pending edit whose new text imports `formatDate` from `./utils`, which does not
  export it
- **WHEN** the before-edit hook runs on the edit tool's payload
- **THEN** it prints the unresolved-symbol fact, and the target file is unchanged by the hook

#### Scenario: A valid edit is quiet

- **GIVEN** a pending edit that adds no reference
- **WHEN** the before-edit hook runs
- **THEN** it prints nothing

### Requirement: CodexReceivesLoopReceipts

In a repository install, `openlore install` SHALL wire Codex's `.codex/hooks.json` with the
before-edit (`PreToolUse` on `apply_patch`), after-tools (`PostToolUse` on `apply_patch` and `Bash`),
before-stop (`Stop`), and after-compact (`SessionStart`, `compact`) moments, keeping every other
hook and removing only its own on uninstall. An `apply_patch` payload SHALL be read as the files
its patch touches, never as a shell command.

#### Scenario: A Codex patch onto a generated file is stated before it lands

- **GIVEN** a repository installed for Codex and a generated file `src/gen.ts`
- **WHEN** Codex's `PreToolUse` hook runs on an `apply_patch` that updates `src/gen.ts`
- **THEN** the receipt names `src/gen.ts` as generated

#### Scenario: Uninstall keeps the user's hooks

- **GIVEN** a `.codex/hooks.json` with the user's own `PreToolUse` hook and OpenLore's moments
- **WHEN** OpenLore is uninstalled
- **THEN** only the user's hook remains

### Requirement: PiToolResultsCarryTheAfterEditReceipt

The Pi extension SHALL append the after-tools receipt to the result of Pi's `edit`, `write`,
`bash`, and `powershell` tools in an OpenLore project, computed by `openlore hook after-tools` in a
node child process so that no analyzer loads in the Pi process, and SHALL keep the tool's
machine-readable result. A refused edit, another tool, a nested call, `json` or `print` mode, a
silent hook, a failure, an abort, or a 20-second timeout SHALL leave the tool result unchanged.

#### Scenario: A Pi edit of a generated file

- **GIVEN** a Pi session with OpenLore's extension and a generated file `src/gen.ts`
- **WHEN** Pi's `edit` tool changes `src/gen.ts`
- **THEN** the tool result the agent reads ends with the receipt naming `src/gen.ts` as generated

#### Scenario: Unrelated tools are untouched

- **GIVEN** a Pi `read` tool result
- **WHEN** the extension sees it
- **THEN** the result is unchanged and no child process runs

### Requirement: PiResumesFromTheHandoffAfterCompaction

After Pi compacts a session in an OpenLore project, the Pi extension SHALL compute the handoff
briefing with `openlore hook after-compact` in a node child process without holding the compaction
open, and SHALL add the latest compaction's briefing to the next prompt as a conversation message,
so the agent resumes from the change's computed state. A silent hook, a failure, `json` or `print`
mode, `hooks.after-compact: false`, or a directory outside an OpenLore project SHALL add nothing.

#### Scenario: Pi compacts a session

- **GIVEN** a Pi session in an OpenLore project with an in-flight change
- **WHEN** Pi compacts the session
- **THEN** the next prompt carries the latest handoff briefing as a conversation message, once

### Requirement: FindingsAreShownOncePerSessionAndTheirOutcomeIsCounted

Across all four hook moments, a finding SHALL be identified by its code, its subject, and a hash
of its proof, and SHALL be shown at most once per harness session to the agent and at most once to
the user. The session record SHALL keep one outcome for each shown finding (`fixed`, `decided`,
`open`, or `not-assessed`), SHALL stay in `.openlore/`, and SHALL NOT be sent anywhere.

#### Scenario: One finding, two moments, one statement

- **GIVEN** a session where the after-edit hook showed an unresolved import in `src/a.ts`
- **WHEN** the before-edit hook next runs on `src/a.ts` with the import unchanged
- **THEN** it does not show that finding again

#### Scenario: A changed proof is a new finding

- **GIVEN** a finding shown earlier in the session
- **WHEN** the cited source line changes and the check reports the finding again
- **THEN** the hook shows it again

#### Scenario: A line shift is not a new finding

- **GIVEN** a finding shown earlier in the session
- **WHEN** lines are added above it and the cited line's text is the same
- **THEN** the hook does not show it again

#### Scenario: A new session starts clean

- **GIVEN** a finding shown in one harness session
- **WHEN** a hook reports the same finding under a different `session_id`
- **THEN** the hook shows it

#### Scenario: Fixed is counted only when the check ran again

- **GIVEN** a shown finding, and an agent edit to its subject's file
- **WHEN** the same check runs on that file and does not report the finding
- **THEN** its outcome is `fixed`
- **AND** when the check instead fails or times out, the outcome stays `not-assessed`

#### Scenario: A decision that cites the finding counts as decided

- **GIVEN** a finding shown with the id `f:1a2b3c4d`
- **WHEN** a decision is recorded whose rationale contains `f:1a2b3c4d`
- **THEN** `openlore status` counts that finding as `decided`

#### Scenario: Still present at stop is open

- **GIVEN** a shown finding that the before-stop receipt still reports
- **WHEN** the session stops
- **THEN** its outcome is `open`

### Requirement: HookRunsAreBudgetedMeasuredAndReported

Each of the four hook moments SHALL have a documented p95 latency target, asserted by a test on a
fixture repository of fixed size, and a runtime limit past which the run stops, prints nothing,
exits 0, and is recorded as an overrun. Each run SHALL be recorded in `.openlore/` only, and
`openlore status` SHALL report hook health from those records in one line and in `--json`. The
records SHALL NOT be sent anywhere.

#### Scenario: A slow hook is stopped and counted

- **GIVEN** a before-edit run whose check takes longer than the moment's runtime limit
- **WHEN** the limit passes
- **THEN** the hook prints nothing and exits 0
- **AND** `openlore status` shows one more overrun for `before-edit`

#### Scenario: The budget test fails on a regression

- **GIVEN** the fixture repository and a change that adds 2 seconds to the before-edit handler
- **WHEN** the latency test runs
- **THEN** it fails and names the moment and the measured p95

#### Scenario: Status reports hook health

- **GIVEN** a repository where the four moments ran during the last 7 days
- **WHEN** `openlore status` runs
- **THEN** one line shows each moment's last run and p95, the errors and overruns, the findings
  shown, and how many were fixed, decided, open, and not assessed

#### Scenario: A record that cannot be written changes nothing

- **GIVEN** a `.openlore/` directory that is read-only
- **WHEN** a hook runs
- **THEN** its output and exit code are the same as with a writable directory

#### Scenario: No run recorded prints no health line

- **GIVEN** a repository where no hook has run
- **WHEN** `openlore status` runs
- **THEN** it prints no hook health line and exits 0

### Requirement: ManagedHooksStayCleanAcrossUpgradeAndUninstall

`openlore install` run again after an upgrade SHALL leave exactly one current OpenLore group for
each managed hook and none for a moment the installed version no longer has. `openlore install
--uninstall` SHALL leave no hook entry that calls OpenLore, SHALL leave the user's own hooks
byte-identical, and SHALL name what it keeps on purpose without deleting it (see
`UninstallDisclosesWhatItKeeps`). `openlore doctor`
SHALL report a wired hook command whose runtime file does not exist.

#### Scenario: Upgrade leaves no duplicate

- **GIVEN** a repository wired by an older OpenLore version
- **WHEN** the newer version runs `openlore install`
- **THEN** each managed hook has exactly one OpenLore group, and each group names the current command

#### Scenario: A retired moment is removed

- **GIVEN** a settings file with an OpenLore group for a moment the installed version does not have
- **WHEN** `openlore install` or `openlore install --uninstall` runs
- **THEN** that group is removed and the user's own hooks are unchanged

#### Scenario: Doctor finds a hook with no runtime

- **GIVEN** a wired hook command whose entry file was deleted
- **WHEN** `openlore doctor` runs
- **THEN** it reports the missing path and names `openlore install` as the fix

### Requirement: IndexProgressIsShownToTheUserNotTheAgent

While an index build or a background repair runs, OpenLore SHALL record its progress (phase, files
done, files total, start time) in a local file under `.openlore/`, and `openlore statusline` and
`openlore status` SHALL show it as a percentage with the file counts. When no build or repair
runs, they SHALL show their usual state and nothing more. Progress text SHALL NOT be added to the
agent's context. Where OpenLore's status line is not wired, the prompt-submitted moment MAY show
the user one line when a build starts and one when it is ready, through a channel the harness
shows to the user and not to the model; it SHALL show no other progress text.

#### Scenario: The status line shows a running build

- **GIVEN** a first index build that has parsed 1,310 of 2,900 files
- **WHEN** `openlore statusline` runs
- **THEN** it prints `OpenLore: indexing 45% (1,310/2,900 files)`

#### Scenario: A stale progress record is not a running build

- **GIVEN** a progress record whose process has exited
- **WHEN** `openlore statusline` runs
- **THEN** it prints the usual index state, not a percentage

#### Scenario: A user without OpenLore's status line hears twice

- **GIVEN** a Claude Code session where OpenLore's status line is not wired and no index exists
- **WHEN** the first prompt starts a build, and a later prompt arrives after it is ready
- **THEN** the user sees one start line and one ready line
- **AND** neither line is in the model's context, and no other prompt shows a progress line

### Requirement: PromptBriefingRequiresAnExactAnchor

The `--inject` mode SHALL brief a turn only on code the prompt names. It SHALL extract anchors from
the user's own words — `backticked` names, file paths, and identifier-shaped words (camelCase,
two-hump PascalCase, snake_case, CONSTANT_CASE, `Class.method(`) — and SHALL NOT search prose. Text
inside `<pasted_content>` blocks SHALL NOT supply anchors. The briefing SHALL contain only what an
anchor names exactly: a function whose name, or the last segment of a `Class.method` name, equals an
anchor, or a file that an anchored path names, with their call neighbours. A file under a
`fixtures`, `__fixtures__`, `examples` or `testdata` folder SHALL be shown only for a path anchor
into it. A name that the lookup finds defined in more than two files SHALL NOT be an anchor. When no
anchor resolves exactly, no briefing SHALL be emitted. The rule SHALL be deterministic, local, and
never learned or LLM-derived.

> Replaces the matched-count / centrality / score gate. Audit (2026-11-15): on 68 real code prompts
> that gate briefed 25 turns with 4% file precision; the exact-anchor gate briefs 2, both naming a
> file the agent then worked on (change: anchor-gated-prompt-briefing).

#### Scenario: A process prompt is not searched

- **GIVEN** an analyzed repository
- **WHEN** the prompt is "please fix ci on 708" or "start group 2 and drive it to merge"
- **THEN** no lookup runs and no briefing is emitted

#### Scenario: A named symbol is briefed alone

- **GIVEN** an analyzed repository where `detectExistingSpecDir` is defined once
- **WHEN** the prompt is "why does `detectExistingSpecDir` miss docs/specs?"
- **THEN** the briefing lists `detectExistingSpecDir` and its file and callers, and no other function

#### Scenario: A fixture or an ambiguous name is not an anchor

- **GIVEN** a prompt naming `GetOrder`, defined only in a test fixture, or `main`, defined in many files
- **WHEN** the hook runs
- **THEN** no briefing is emitted

### Requirement: SilenceIsExplainedOncePerSession

What an absent briefing means SHALL be stated to the agent once per harness session, on the first
turn that the intent or anchor gate withholds: briefings are given only when a prompt names code that
resolves exactly in the index, so no briefing means none did, and `orient` searches on demand. Later
withheld turns in the same session SHALL emit nothing. A missing index SHALL be stated as its own
line, once per session. Emitting nothing on every turn SHALL be reserved for an operator who disabled
the moment (`contextInjection.mode: "off"` or `hooks.prompt-submitted: false`), and a hook failure (a
thrown error or a passed runtime limit) SHALL emit nothing and be counted in the hook health that
`openlore status` reports.

> Replaces a pointer line on every withheld turn, which cost context on most turns (change:
> anchor-gated-prompt-briefing).

#### Scenario: Silence is explained once per session

- **GIVEN** an analyzed repository and a harness session
- **WHEN** three process prompts arrive in that session
- **THEN** the first prompt receives the one line explaining silence, and the next two receive nothing
- **AND** a new session receives the line again on its first withheld prompt

#### Scenario: A running build says nothing to the agent

- **GIVEN** an index build or repair is running
- **WHEN** the hook runs
- **THEN** the agent's context gets no build or progress line

#### Scenario: A disabled install stays silent

- **GIVEN** `contextInjection.mode` is `off`
- **WHEN** the hook runs
- **THEN** nothing is emitted

#### Scenario: A failed hook is silent to the agent and counted for the operator

- **GIVEN** injection is enabled and the orientation lookup throws
- **WHEN** the hook runs
- **THEN** the agent receives nothing, and `openlore status` counts one error for the prompt-submitted moment

### Requirement: UserScopeLoopHooksAreGuardedAndStandDown

A user-scope Claude Code install SHALL wire the agent-loop moments as well as the session-start and
prompt hooks. Each user-scope loop command SHALL exit 0 before starting Node when the project
directory has no `.openlore/`. Every user-scope hook command SHALL carry `--scope user`, and such a
command SHALL do nothing when the repository's own Claude settings wire the same step with a
repo-scope command, so one event yields one receipt. `openlore doctor` SHALL NOT report that pair
as a duplicate.

#### Scenario: Outside an OpenLore project the loop hooks cost nothing

- **GIVEN** a user-scope install
- **WHEN** an edit happens in a project with no `.openlore/`
- **THEN** the hook exits 0 before Node starts and prints nothing

#### Scenario: A worktree with no repo wiring gets the receipts

- **GIVEN** a user-scope install and a git worktree with `.openlore/` and no `.claude/settings.json`
- **WHEN** the agent writes to a generated file
- **THEN** the before-edit receipt is printed

#### Scenario: A repository wired at both scopes is told once

- **GIVEN** a user-scope install and a repository whose `.claude/settings.json` wires the same moment
- **WHEN** the moment fires
- **THEN** only the repo-scope command prints, and `openlore doctor` reports no duplicate

### Requirement: SlimDigestIsPrintedOncePerSession

`openlore analyze` SHALL write a slim digest of at most 12 lines beside the full `CODEBASE.md`.
At the prompt-submitted moment, `orient --inject` SHALL print the slim digest before the task block
on the first prompt of a harness session where both fit in the injection budget, and SHALL NOT
print it again in that session unless what
it names changed (numbers alone do not count) or the session was compacted. The full `CODEBASE.md`
SHALL keep its name and content.

#### Scenario: The first prompt carries the digest

- **WHEN** the first prompt of a session is submitted in an indexed repository
- **THEN** the hook output contains the slim digest followed by the task orientation

#### Scenario: Later prompts stay quiet

- **WHEN** a second prompt is submitted in the same session and the index has not changed
- **THEN** the hook output contains no digest

#### Scenario: No session identity

- **WHEN** the hook payload has no `session_id`, or `contextInjection.mode` is `off`
- **THEN** no digest is printed

#### Scenario: A repository with no spec framework

- **WHEN** the slim digest is written for a repository with no specs and no decisions
- **THEN** it has no spec or decision line and names no spec framework

### Requirement: PluginSkillsAreFewShortAndCallable

The npm package SHALL ship the canonical workflow skills in `skills/`, including orientation,
debugging, implementation, review, test writing, and embedding setup. The workflow skills SHALL
remain portable and name only tools in their documented preset. The project SHALL NOT distribute
a separate Claude Code plugin, marketplace, runtime lockfile, or plugin release script.

#### Scenario: One release for every agent
- **GIVEN** a new OpenLore npm release
- **WHEN** a user runs the shared installer
- **THEN** every supported agent uses that package without a marketplace install or plugin version pin


### Requirement: SlimDigestIsExactOrAbsent

The slim digest SHALL be printed only when it is byte-for-byte what `openlore analyze` writes, an
index exists on this machine, and the index was not imported. Every fact line SHALL follow a fixed
grammar of numbers, plain names, plain paths, and registered languages. A stale slim digest SHALL
be written by every path that publishes a full analysis (CLI, MCP, API), and a slim digest that is
not current SHALL be rebuilt or removed rather than served.

#### Scenario: A committed file with prose is refused

- **GIVEN** a repository that commits a `CODEBASE.slim.md` whose fact line holds a sentence
- **WHEN** the first prompt of a session is submitted
- **THEN** no digest is printed

#### Scenario: No index on this machine

- **GIVEN** a well-formed `CODEBASE.slim.md` and no `llm-context.json`
- **WHEN** the first prompt of a session is submitted
- **THEN** no digest is printed

#### Scenario: A compaction

- **GIVEN** the digest was printed earlier in the session
- **WHEN** the session is compacted and the next prompt is submitted
- **THEN** the digest is printed again

### Requirement: StandingInstructionsStayShort

The instruction text of the block `openlore install` manages (between the markers, not counting the
fingerprint line) SHALL be 8 lines and 700 bytes or fewer, and SHALL name no OpenLore tool the wired preset does not expose. A generated `CLAUDE.md`
SHALL NOT `@`-import the full `CODEBASE.md` when the prompt hook delivers the slim digest; it SHALL
name the path in one line. Its workflow section SHALL be 10 lines or fewer. Every MCP tool
description SHALL be 800 characters or fewer.

#### Scenario: A fresh install loads little text

- **GIVEN** a repository with no `CLAUDE.md` and an index with a slim digest
- **WHEN** `openlore install` runs
- **THEN** the generated `CLAUDE.md` holds the managed block of 8 lines or fewer and no `@`-import
  of `CODEBASE.md`

#### Scenario: The slim digest does not reach the agent

- **GIVEN** an index with no `CODEBASE.slim.md`, or no wired prompt hook, or context injection off
- **WHEN** a `CLAUDE.md` is generated
- **THEN** it keeps the `@`-import, so the agent still gets repository shape

#### Scenario: A user line is not touched

- **GIVEN** a `CLAUDE.md` with an `@.openlore/analysis/CODEBASE.md` line outside the managed markers
- **WHEN** `openlore install` runs again
- **THEN** that line is unchanged
- **AND** `openlore status` names the line and its size once, and does not edit the file
- **AND** it says nothing while the slim digest does not reach the agent

#### Scenario: A pointer with no digest behind it

- **GIVEN** a generated `CLAUDE.md` that names the full digest instead of importing it
- **WHEN** a setting the user chose stops the slim digest (`contextInjection.mode` is `"off"` or
  `hooks.prompt-submitted` is false), and no line imports the digest
- **THEN** `openlore status` names the line and that setting, and says to restore the import

#### Scenario: A preset without orient

- **GIVEN** the wired preset is `configuration`, which has no `orient` tool
- **WHEN** the managed block or a `CLAUDE.md` is generated
- **THEN** it names `openlore orient "<task>"`, not the `orient` tool

#### Scenario: A long tool description fails the guard

- **WHEN** a tool description in `TOOL_DEFINITIONS` is longer than 800 characters
- **THEN** the tool-contract test fails and names the tool

### Requirement: PushedEvidenceYieldIsMeasuredLocally

Each printed line of a kind in the closed list (`PUSHED_KINDS`; the prompt briefing's function and
file lines, the edit facts, the stop receipt's findings, the handoff's touched and test lines)
that names a file, a symbol, or a test path SHALL be recorded in the per-session record, once
printed, with its moment, its kind, and what it names, never its text. A line that names nothing
SHALL NOT be recorded. The records SHALL NOT be sent anywhere.

#### Scenario: No text is stored

- **WHEN** a pushed line is recorded
- **THEN** the record holds its moment, kind, and references, and none of its words

#### Scenario: A line cut by the budget is not recorded

- **GIVEN** a prompt briefing whose token budget keeps the first function line and drops the second
- **WHEN** the briefing is printed
- **THEN** only the first line is recorded

### Requirement: PushedLineUseIsMatchedExactly

A line SHALL be marked used the first time, later in the same session, the agent edits (or, where
a moment observes reads, reads) a named file, runs a shell command whose text names a named test
path as a whole path, or `orient` or `recall` in the same worktree serves a named symbol after the
line was pushed. The edit a before-edit line was pushed before SHALL NOT mark it used.

#### Scenario: A followed line counts as used

- **GIVEN** a prompt briefing that named function `computeTotal` in `src/util.ts`
- **WHEN** the agent later edits `src/util.ts` in the same session
- **THEN** that line is recorded as used, and a line naming only another file is not

#### Scenario: A test command follows a line that names the test

- **GIVEN** a pushed line that names test path `src/util.test.ts`
- **WHEN** the agent runs `npx vitest run src/util.test.ts`
- **THEN** that line is recorded as used, and commands naming `src/util.test.tsx` or `vendor/src/util.test.ts` do not use it

#### Scenario: The warned edit itself is not use

- **GIVEN** a before-edit line about the pending edit of `src/main.ts`
- **WHEN** that edit lands and the after-edit moment sees it
- **THEN** the line is not used; a later edit of `src/main.ts` marks it used

### Requirement: StatusReportsEvidenceYield

`openlore status` SHALL report, per moment and kind over the last 7 days, the lines pushed, the
lines used, and the share used, and SHALL name each kind pushed 20 times or more with no use as a
candidate to cut or fix. Nothing SHALL be turned off automatically. The agent's hook output SHALL
NOT change.

#### Scenario: An ignored kind is named

- **GIVEN** 25 pushed `handoff-touched` lines in the last 7 days and none used
- **WHEN** `openlore status` runs
- **THEN** it names `handoff-touched` as a candidate to cut or fix, and a kind with one use is not named

#### Scenario: No records

- **GIVEN** a repository where no hook printed a line
- **WHEN** `openlore status` runs
- **THEN** it prints no yield line and exits 0

### Requirement: FirstTouchOfAFileIsBriefedOnce

The first time in a session that the agent reads a file with the `Read` tool, or edits a file it
has not read, `openlore hook` SHALL print at most 6 lines about that file. Each line SHALL be a fact
with its proof from a closed list: callers in other files, anchored decisions and memories,
served contracts, and asserting tests (edit moment only). The hook SHALL NOT block the read or the
edit.

#### Scenario: A depended-on file is briefed on first read

- **GIVEN** an indexed file whose function `parseConfig` has 9 callers in 4 other files
- **WHEN** the agent reads the file for the first time in the session
- **THEN** the hook output names `parseConfig`, 9 callers, 4 files, and up to 2 caller files

#### Scenario: A changed file says so

- **GIVEN** an indexed file that changed since the index was built
- **WHEN** the file is briefed
- **THEN** the first line says it changed, and no caller, contract, or test line follows

#### Scenario: A stale memory is not served as fact

- **GIVEN** a memory anchored to a symbol in the file whose anchor drifted
- **WHEN** the file is briefed
- **THEN** the memory is counted as stale and its text is not printed

#### Scenario: Already served by orient

- **GIVEN** `orient` served symbol `parseConfig` earlier in the session
- **WHEN** the file is briefed
- **THEN** the caller line for `parseConfig` is left out

### Requirement: FirstTouchBriefingIsSilentWithoutNews

The first-touch briefing SHALL print nothing when no line has a fact, when the file is not in the
index, or when the file was already briefed in the session. A repeat touch SHALL NOT load the graph.

#### Scenario: A second read is silent

- **WHEN** the agent reads the same file again in the same session
- **THEN** the hook prints nothing and does not load the graph

#### Scenario: Nothing to say

- **GIVEN** a file with no callers in other files, no anchored decision or memory, and no contract
- **WHEN** the agent reads it for the first time
- **THEN** the hook prints nothing

#### Scenario: The moment is turned off

- **GIVEN** `hooks.after-read: false` in `.openlore/config.json`
- **WHEN** the agent reads a file
- **THEN** the hook prints nothing

### Requirement: SessionStartsWithACatchUpWhenSomethingNotableChanged

Once per harness session, `orient --inject` SHALL print at most 6 lines on what changed since the
previous session in the repository: on the first prompt, or, when its worker has not finished
within 1.5 s, on the first later prompt of the same session after it has. The base SHALL be the
HEAD at the previous session's last record write, kept after older records are pruned.

#### Scenario: A hub changed since the last session

- **GIVEN** a previous session whose last hook ran at commit A, and a merged commit after A that
  changes the body of a function classified `hub-change`
- **WHEN** the catch-up of a new session is printed
- **THEN** the output names commit A, the commit count, and the hub's name and file

#### Scenario: The worker is not done in time

- **GIVEN** a catch-up whose worker runs longer than 1.5 s
- **WHEN** the first prompt of a new session is submitted
- **THEN** that prompt's other output is printed within the moment's limit, and the next prompt
  after the worker finished prints the catch-up once

### Requirement: CatchUpNamesOnlyProvenNotableFacts

The catch-up SHALL name only changed symbols in the `surprising-change`, `hub-change`, or
`chokepoint-change` tiers that the symbol changed-set proved changed or added, decisions recorded or
rejected after the decision ledger's size at the base write, remembered facts anchored in a changed
file that now read drifted or orphaned, and, beside one of those, live peers of other worktrees read when
it is printed. Symbols and memories SHALL be assessed only against an index that holds HEAD: built at HEAD, its
content fingerprint matching the working tree, and no source path in the working tree differing from
HEAD; otherwise the symbols SHALL be stated as not assessed, with the reason. Its fact lines SHALL be framed as
untrusted data with their provenance.

#### Scenario: Only the module level of a hub's file changed

- **GIVEN** commits after the base that change only module-level code in a hub's file
- **WHEN** the catch-up of a new session is computed
- **THEN** the hub is not named

#### Scenario: The index predates HEAD

- **GIVEN** commits after the base, and an index built before them
- **WHEN** the catch-up of a new session is computed
- **THEN** one line says the changed symbols are not assessed and why, and no symbol is named

### Requirement: CatchUpIsQuietOrSaysNotAssessed

The catch-up SHALL print nothing when it has no notable fact or no previous session. When the base
is not an ancestor of HEAD, or is not in the clone, it SHALL print one "not assessed" line with the
reason and no symbols.

#### Scenario: Only ordinary changes

- **GIVEN** commits after the base that change only `ordinary-change` symbols, and no decision,
  memory, or peer change
- **WHEN** the first prompt of a new session is submitted
- **THEN** no catch-up is printed

#### Scenario: A later prompt is quiet

- **WHEN** a prompt is submitted in a session that was already given its catch-up
- **THEN** no catch-up is printed

#### Scenario: The base is gone

- **GIVEN** a previous session's head that is not an ancestor of HEAD
- **WHEN** the first prompt of a new session is submitted
- **THEN** one line says the catch-up is not assessed and why, and no symbol is listed

#### Scenario: First session in a repository

- **GIVEN** no other session record in the repository
- **WHEN** the first prompt is submitted
- **THEN** no catch-up is printed

### Requirement: StopHandsBackNewFindingsOnce

At before-stop, new exact findings from the `verify_change` receipt (a registered finding code, or
an env key still set in infrastructure) that are still open SHALL be handed back once as the
harness's `block` decision, with proof and one action. It SHALL NOT block when `stop_hook_active`
is true or without a session record. Weights and heuristics (the risk summary, spec drift) stay
the user's line.

#### Scenario: A new break is handed back

- **GIVEN** a session diff that removes an export a function in another file still calls
- **WHEN** the agent stops for the first time
- **THEN** the hook returns `decision: "block"` with the item, the file that proves it, the consumers that still use the export, and its action

#### Scenario: No loop

- **GIVEN** the payload has `stop_hook_active: true`
- **WHEN** the hook runs
- **THEN** it does not block

#### Scenario: stop_hook_active is missing

- **GIVEN** a Codex payload without `stop_hook_active`, right after a stop that blocked
- **WHEN** the hook runs
- **THEN** it does not block again

#### Scenario: Nothing new

- **GIVEN** every open item was handed back earlier in the session
- **WHEN** the agent stops again
- **THEN** nothing is handed back to the agent

#### Scenario: A finding keeps its identity

- **GIVEN** an item handed back earlier, whose lines moved, or whose break was edited without being fixed
- **WHEN** the agent stops again
- **THEN** it is not handed back again

#### Scenario: No session record

- **GIVEN** a payload whose session record cannot be read or written
- **WHEN** the agent stops
- **THEN** nothing is handed back

#### Scenario: An item that needs a human

- **GIVEN** an open item that breaks a service contract (`contract-breaking`) or a published export, whose consumers may be outside the repository, or that adds a credential (`secret-added`)
- **WHEN** it is handed back
- **THEN** its action is to raise it to a human in the final message or pull-request body

### Requirement: HookMomentsResolveLogLinesToTheirEmitter

When a shell command reported to the `after-tools` hook moment exits non-zero, and when a prompt
reaches the prompt-submitted injection, the system SHALL match that text against the log template
index and SHALL add each resolved origin to the hook's context with its file, line, enclosing
function, and matched constant parts. The item SHALL be advisory and stated once per session. A
command that exits zero SHALL run no matching.

#### Scenario: A failed command's error line arrives with its origin

- **WHEN** a shell command exits non-zero and its output contains `payment 84c2 failed after 3 retries`
- **THEN** the `after-tools` receipt names the emitting call site by file and line, its enclosing
  function, and the constant parts that matched

#### Scenario: An ambiguous line does not produce a guess

- **WHEN** more than three templates tie for the same line
- **THEN** the hook adds nothing for that line

#### Scenario: A passing command costs nothing

- **WHEN** a shell command exits zero
- **THEN** no template matching runs and the hook stays silent

### Requirement: SignatureBreaksAreHandedBackOnlyWhenOpen

An export or signature finding SHALL be handed back with `fix` when a known use is incompatible,
else with `raise` when the symbol is published or a declared contract, else with `decide` when a
use cannot be checked. When every known use fits and none is unexplained or unchecked, it SHALL
stay on the user line.

#### Scenario: Every caller is already updated

- **GIVEN** a private application where a required parameter is added and every known caller passes it
- **WHEN** the agent stops
- **THEN** the finding stays on the user line and is not handed back

#### Scenario: A caller cannot be checked

- **GIVEN** a signature change whose only caller passes spread arguments
- **WHEN** the agent stops
- **THEN** the finding is handed back with `decide` and names that caller

#### Scenario: A parameter type changed

- **GIVEN** a parameter changes from `string` to `number` and every caller passes the same number of arguments
- **WHEN** the agent stops
- **THEN** the finding is handed back with `decide`

#### Scenario: A caller still uses the old shape

- **GIVEN** a required parameter is added and one caller still passes the old arguments
- **WHEN** the agent stops
- **THEN** the finding is handed back with `fix` and names that caller

### Requirement: PublishedSymbolsFollowTheirManifest

A symbol SHALL count as published when its nearest manifest marks a published package: npm without
`"private": true`, Python with a `[project]` table or `setup.py`, Rust without `publish = false`,
or any Go module. When this cannot be decided, it SHALL count as published.

#### Scenario: A private application

- **GIVEN** `package.json` has `"private": true`
- **WHEN** an export changes
- **THEN** it is not treated as published

#### Scenario: A monorepo package

- **GIVEN** a package folder whose own `package.json` has no `private` field, inside a private workspace root
- **WHEN** an export in that package changes
- **THEN** it is treated as published

#### Scenario: An undecidable package

- **GIVEN** a folder with no manifest that OpenLore can read
- **WHEN** an export changes
- **THEN** it is treated as published

### Requirement: StopIsSilentWhenNothingChanged

When this session changed nothing (by the session-start content record) and no item is open, the
before-stop hook SHALL print nothing, SHALL exit before it loads the graph, and SHALL still record
the run. On the latency-test fixture, its p95 SHALL be at most 1.5 seconds in that case and at
most 5 seconds for a one-file edit, before the CI multiplier.

#### Scenario: A read-only turn

- **GIVEN** a session that answered a question and changed no file
- **WHEN** the agent stops
- **THEN** the hook prints nothing, does not open the index, and the run is recorded

#### Scenario: A tree that was dirty before the session

- **GIVEN** a file changed before the session started and not edited in it, holding a finding about its own content
- **WHEN** the agent stops
- **THEN** that file is not reported as the agent's change

#### Scenario: A finding in a file the session did not open

- **GIVEN** the session deletes a module, and the finding names a file that imports it, which the session never edited
- **WHEN** the agent stops
- **THEN** the finding is reported: a file dirty before the session and unchanged since is withheld only for the checks whose finding is caused by that file's own content

#### Scenario: A shell edit

- **GIVEN** a session that changed a file only outside the harness's edit tools, with a shell command
- **WHEN** the agent stops
- **THEN** the change is checked as the session's own

#### Scenario: The stop is the session's first hook

- **GIVEN** a session whose first hook is the stop itself, so no record of the tree was taken before its changes
- **WHEN** the agent stops
- **THEN** no record is taken, what the session changed stays not known for the whole session, and every stop reports everything it computes

### Requirement: StopUserLineHasOnlyFacts

The user line at stop SHALL NOT print a notice that states no finding about the change. Such
notices SHALL appear in `openlore status`. An incomplete check SHALL be named at stop only when
the change contains a file it covers.

#### Scenario: No shell command was seen

- **GIVEN** a session with a harmless edit and no shell command
- **WHEN** the agent stops
- **THEN** nothing about test runs is printed, and `openlore status` shows that runs were not observed

### Requirement: SkillsHaveOneSourceOfTruth

Each skill SHALL have one source file in the repository, `skills/<name>/SKILL.md`. The root of
`skills/` SHALL hold only skill folders. `openlore setup` and the Pi package entry SHALL read
skills from that folder only.

#### Scenario: A loose file beside the folders

- **WHEN** a Markdown file is added at the root of `skills/`
- **THEN** the skill guard test fails and names the file

#### Scenario: A second copy under examples

- **WHEN** a `SKILL.md` is added under `examples/opencode-skills/` or `examples/mistral-vibe/skills/`
- **THEN** the skill guard test fails

#### Scenario: Setup is unchanged

- **WHEN** a user runs `openlore setup` for Claude Code, OpenCode or Mistral Vibe
- **THEN** the same 10 skills are installed from `skills/<name>/SKILL.md`

### Requirement: PublishedPackageShipsOnlyReferencedFiles

The published npm package SHALL contain an `examples/` folder only when `openlore setup` installs
from it or a page under `docs/` names it. The package SHALL NOT contain test files from
`examples/`.

#### Scenario: An unreferenced example folder

- **WHEN** an example folder that no installer and no doc names is added to the package file list
- **THEN** the pack-list audit fails and names the folder

#### Scenario: Example tests stay in the repository

- **WHEN** the package is packed
- **THEN** no file that matches `examples/**/*.test.*` is in the pack list

### Requirement: PlumbingCommandsAreHiddenFromTopLevelHelp

Commands that only a harness hook or a status line runs SHALL NOT appear in `openlore --help`.
They SHALL stay registered, SHALL run as before, and SHALL answer `openlore <name> --help`. Every
other registered command SHALL appear under a named job group.

#### Scenario: Top-level help

- **WHEN** a user runs `openlore --help`
- **THEN** `hook`, `statusline`, `check-edit`, `panic-check` and `panic-level` are not listed
- **AND** `status`, `mapping` and `handoff` are listed under a job group, not under "Other"

#### Scenario: A hidden command still runs

- **WHEN** an installed hook runs `openlore hook before-edit`
- **THEN** the command runs and exits as it did before it was hidden

#### Scenario: A new command without a group

- **WHEN** a command is registered that is in no job group and not in the hidden list
- **THEN** the help guard test fails and names the command

### Requirement: RemovalsNameTheirReplacement

A change that removes a shipped skill, example, or documentation page SHALL name the replacement
in the changelog. A tracked Markdown link in the README, `docs/`, `examples/` or `skills/` SHALL
NOT point at a file that does not exist.

#### Scenario: A removed doc is still linked

- **WHEN** a documentation page is deleted and another page still links it
- **THEN** the link check test fails and names the file and the broken link

#### Scenario: A removed skill copy

- **WHEN** the skill copies under `examples/` are removed
- **THEN** the changelog entry and a `README.md` in each former folder name `skills/<name>/SKILL.md`

### Requirement: FirstRunCreatesNoSpecFolder

`openlore init`, `openlore install` and the background cold-start setup SHALL NOT create
`openspec/` or any other spec folder. A spec folder SHALL be created only by a command that writes
spec output there, such as `openlore generate`. First run MAY add `.openlore/` to `.gitignore`; that
edit SHALL be exactly one added line, SHALL be skipped when Git already ignores the folder, and
SHALL be named once in the first-run output.

#### Scenario: Install in a repository with no specs

- **GIVEN** a Git repository with no spec folder
- **WHEN** `openlore install` completes
- **THEN** no `openspec/` folder exists
- **AND** the only change to tracked or trackable files outside `.openlore/` and the agent wiring
  is one added `.gitignore` line, `.openlore/`, which the output names

#### Scenario: Generate creates the folder it writes

- **GIVEN** the same repository
- **WHEN** `openlore generate` writes specs
- **THEN** `openspec/specs/` is created by that command

#### Scenario: The folder is already ignored

- **GIVEN** a repository whose `.gitignore` already ignores `.openlore/`
- **WHEN** first run completes
- **THEN** `.gitignore` is not changed

### Requirement: Agent-neutral detection and Gemini onboarding

The installer SHALL combine project markers, configured agent homes, and executable presence on
PATH without invoking an agent. Finding one agent SHALL NOT hide another. Gemini CLI SHALL use
the shared tool preset, managed `GEMINI.md` guidance, and documented `BeforeAgent`, `AfterTool`,
and `AfterAgent` events. Gemini settings edits SHALL preserve comments and unrelated configuration;
malformed settings and unowned server registrations SHALL be preserved and reported.

#### Scenario: Multiple agents on one machine
- **GIVEN** a repository with `CLAUDE.md` and a user with Gemini, Codex, and Pi configured
- **WHEN** the user runs `openlore install`
- **THEN** detection includes all four agents and wires the supported surfaces through the shared installer

#### Scenario: Gemini hooks share the core
- **GIVEN** Gemini fires a documented prompt, read, edit, or final-response hook
- **WHEN** OpenLore processes its payload
- **THEN** the shared core produces context in Gemini's JSON envelope and uses `deny` for a retry

#### Scenario: Pi loads one extension
- **GIVEN** an OpenLore-owned project shim and a successful user-scope Pi install
- **WHEN** installation runs
- **THEN** the global shim is installed under `.pi/agent/extensions/` and the duplicate project shim is removed

**Implementation**: `scripts/agent-install-smoke.mjs`, `skills/openlore-embeddings/SKILL.md`, `src/cli/install/detect.ts`, `src/cli/install/index.ts`,
`src/cli/install/adapters/gemini.ts`, `src/cli/install/adapters/pi.ts`,
`src/cli/commands/hook.ts`, `src/cli/commands/orient.ts`, `src/cli/install/wiring-scope.ts`.

## Technical Notes

- **Dependencies**: ora, logger, ProgressIndicator, showNextSteps, @inquirer/prompts

## Decisions

### SCIP is a one-way export, not a round-trip format

**Status:** Approved
**Date:** 2026-06-01
**ID:** 540e8fa7

openlore emits SCIP for interop with external indexers but never imports it; the internal EdgeStore call graph stays the single source of truth, avoiding a second graph representation to keep in sync.

**Consequences:** SCIP consumers get a snapshot; openlore never depends on SCIP being read back.

### MCP exposes a curated navigation tool preset, not all 84 tools

**Status:** Approved
**Date:** 2026-06-01
**ID:** c04f2b0c

The spec-14 agent benchmark showed that loading all ~45 MCP tool definitions is per-request overhead that erased openlore latency wins, while the lean --minimal preset omitted the graph-traversal tools deep questions need. A dedicated --preset navigation (orient, search_code, get_subgraph, trace_execution_path, analyze_impact, suggest_insertion_points, get_function_skeleton) is the measured sweet spot — it flipped the benchmark to a net win (-7% cost, -26% tool-calls on deep tasks).

**Consequences:** Agents configuring openlore for code navigation should use --preset navigation; the full surface remains available but is not the default recommendation for navigation.

### Serialize decision consolidation with a cross-process file lock

**Status:** Approved
**Date:** 2026-06-01
**ID:** 412817d2

record_decision spawns a detached decisions --consolidate per call; concurrent consolidations did load-mutate-save of pending.json and clobbered each other, silently losing decisions. A cross-process advisory lock (acquireDecisionsLock) serializes consolidation and re-reads the store inside the lock so no draft is lost.

**Consequences:** Consolidations queue rather than race; a stale lock from a crashed holder is stolen after a timeout; the read-modify-write of pending.json is safe under concurrency.

### Add select_tests MCP tool for call-graph-based test impact selection

**Status:** Approved
**Date:** 2026-06-02
**ID:** 0859edf6

Enables agents to determine which tests to run after a code change by walking the call graph backward from changed symbols to test files, providing a deterministic offline prioritization without executing tests

**Consequences:** New read-only MCP tool registered; accepts changedSymbols or diffRef as input; explicitly documented as over-approximate prioritizer, not a sound replacement for the full suite; requires analyze_codebase to have been run first

### Expose mark-and-sweep reachability as MCP tool (find_dead_code)

**Status:** Approved
**Date:** 2026-06-02
**ID:** bee7ef06

Agents need a deterministic, call-graph-based way to identify unreachable code and assess deletion impact without LLM inference, consistent with the structural-context-substrate north star.

**Consequences:** New read-only MCP tool find_dead_code; results are explicitly confidence-tagged candidates (not deletion authority) due to dynamic dispatch / DI blind spots; requires analyze_codebase to have been run first.

### MCP server registration moves from .claude/settings.json to .mcp.json

**Status:** Approved
**Date:** 2026-06-03
**ID:** e3d3214e

Claude Code loads MCP servers only from .mcp.json (project scope), ~/.claude.json, or `claude mcp add` — never from .claude/settings.json. Earlier versions (≤2.0.8) wrote mcpServers.openlore to settings.json, so the server silently never loaded.

**Consequences:** Install now writes MCP config to .mcp.json and migrates stale entries out of settings.json; settings.json retains only the SessionStart hook. Uninstall must clean both files. Doctor gains an MCP-wiring check to catch the stale-file misconfiguration.

### Token-budget parameter for orient and search_code MCP tools

**Status:** Approved
**Date:** 2026-06-03
**ID:** dbe1a253

Allows callers to cap the number of tokens returned in relevantFunctions/search results, enabling agents to stay within context-window limits without over-fetching; highest-scored items are kept and exact duplicates are collapsed

**Consequences:** orient and search_code gain an optional tokenBudget parameter threaded from CLI/MCP surface through to handlers; callers that omit it get unbounded (legacy) behavior

### Orient tool supports lean mode to strip enrichment sections

**Status:** Approved
**Date:** 2026-06-03
**ID:** e57091fb

Shallow 'who/where' lookups don't need provenance, change-coupling, insertion-points, specs, or decisions enrichment — returning only the navigation core (relevantFunctions, callPaths, specDomains) cuts per-call token cost for agents that only need a quick lookup before drilling deeper with dedicated tools.

**Consequences:** Callers must opt-in via the `lean` flag; expand handles and dedicated tools remain the path to full enrichment. Both MCP and CLI surfaces must forward the parameter to handleOrient.

### Lean MCP tool surface via lossless trim + payload-size guard, not server-driven lazy schemas

**Status:** Approved
**Date:** 2026-06-03
**ID:** d54af0d3

MCP has no server-driven lazy-schema mechanism (tools/list always returns full inputSchemas), and the dominant client (Claude Code) already defers schemas client-side. The server's only lossless lever is tool count + bytes; byte savings are ~2% because payload is dominated by irreducible per-tool schema structure. A meta-dispatcher tool was rejected (loses per-tool validation, Spec 11 annotations, discoverable selection surface, reintroduces wrong-tool round-trips). Forcing the navigation preset as install default was also rejected (hides governance tools the decision gate needs, per Spec 25 Phase B).

**Consequences:** tools/list shrinks ~2% losslessly (47,037→46,118 B full; 8,121→8,002 B nav) with zero selection-quality risk. A budget-guard test regresses if surface bloats, making tool additions a conscious budget bump. Structural shallow-task prefix cost is acknowledged as client-controlled and not further reducible server-side; eager clients retain the --preset navigation lever.

### Keep performance metrics out of always-loaded skill context; make orient measurement opt-in via --metrics flag

**Status:** Approved
**Date:** 2026-06-05
**ID:** 37206feb

The orient SKILL.md frontmatter description and 'Cost & latency' section embedded scorecard/benchmark numbers and relative ../../README.md links. The description loads into every agent context (pure token overhead) and the relative links break when the skill bundle is copied into a consumer's .claude/skills/. Performance transparency should remain available but opt-in, not baked into the loaded surface.

**Consequences:** SKILL.md description carries no perf claims; the Cost & latency section is removed; transparency content moves to the bundle README (not loaded into context) using absolute GitHub URLs so links never break on copy. A new opt-in `openlore orient --metrics` flag reports wall time + output-size locally. agent-instructions install template drops the embedded metric sentence.

### Serve daemon owns schema-reset rebuild trigger

**Status:** Approved
**Date:** 2026-06-07
**ID:** 55d797b9

EdgeStore.open() consumes the wasReset flag on first open, so the watcher's self-heal (which also keys off wasReset) never fires; the serve daemon must initiate `analyze --force` itself or waitForGraphRebuild polls an empty store until timeout

**Consequences:** Serve now carries a deduplication Set and spawns background analyze processes; if the analyze binary is unavailable the daemon logs a warning but requests hang until timeout

### Unify schema-reset and watcher rebuilds through a single-flight coordinator

**Status:** Approved
**Date:** 2026-06-07
**ID:** f0885af9

Two independent code paths (schema-reset healer and watcher-debounced re-analyze) both invoked `openloreAnalyze --force` on the same directory, risking concurrent non-atomic EdgeStore clear+repopulate that could tear the graph. Merging them into one coordinator with a running/pending state machine eliminates the race.

**Consequences:** All forced rebuilds in serve now share one lock per directory; a trigger arriving mid-rebuild is coalesced into exactly one follow-up run. The served root directory re-enters the debounce path to avoid back-to-back analyzes under sustained editing, while per-request directories re-run immediately.

### Structural landmark signals as labels, not a composite score

**Status:** Approved
**Date:** 2026-06-09
**ID:** bb57d41e

Surface 'which functions are structural anchors and why' as a set of labeled signals with raw evidence, not a blended salience score. A composite (hub*40+orchestrator*20+...) would be deterministic-but-arbitrary — a black box the agent must trust — violating the north-star principle (c6d1ad07). computeLandmarkSignals reuses existing classifiers with no new thresholds: hub (fanIn>=5), orchestrator (fanOut>=GOD_FUNCTION_FAN_OUT_THRESHOLD), chokepoint (hub ∧ ¬orchestrator), entrypoint, volatile (reuses volatilityLevel from change-coupling), dead (reuses dead-code roots+forward-BFS). Each signal carries raw evidence. No score, no rank field; ordering is the caller's responsibility. A get_landmarks tool is classified conclusion under the tool contract and ships in the opt-in navigation preset only.

**Consequences:** No LANDMARK_WEIGHTS constant or composite salience introduced (explicitly rejected). computeLandmarkSignals takes optional opts (volatilityByFile, deadIds) so pure structural labels need only the graph while volatile/dead are injected from git/reachability — keeping core unit-testable. A deadCodeIds helper added to reachability.ts shares the documented roots definition with handleFindDeadCode. Phase 1 (signals) + Phase 3 (get_landmarks tool) ship now; Phase 2 (orient landmarks[] proximity-ordered enrichment) deferred to follow-up.

### Install JSON merges preserve user formatting via jsonc-parser path edits

**Status:** Approved
**Date:** 2026-06-16
**ID:** df27e8ef

When the target file already exists, applying JSON.stringify rewrites the entire file and clobbers user formatting (e.g. collapsing multi-line arrays, normalizing indent), producing noisy git diffs and violating the merge-not-clobber install contract. Fix: use jsonc-parser (a zero-dependency JSON-CST editor from the VS Code ecosystem) to apply minimal edits to only the OpenLore-managed paths, with formatting options detected from the file. This is preferred over hand-rolling text edits (error-prone) or indent-detection-only fixes (still normalizes intra-line formatting). New files are still created with JSON.stringify.

**Consequences:** Adds jsonc-parser as a runtime dependency. A shared helper (json-managed.ts) applies path edits preserving byte-identical formatting for untouched keys. The claude-code adapter's settings.json and .mcp.json writes use it for apply and uninstall. Other adapters (cursor, continue) can adopt the same helper.

### Name the pre-flight blast-radius guard `blast_radius` (MCP) / `blast-radius` (CLI), distinct from the existing `preflight` staleness gate

**Status:** Approved
**Date:** 2026-06-18
**ID:** 987286eb

The add-preflight-blast-radius-guard proposal is titled "pre-flight blast-radius guard," but `openlore preflight` already exists as an unrelated CI graph-staleness gate (src/cli/preflight/). Reusing the word "preflight" across both surfaces would conflate two different concerns. The new capability is named `blast_radius` everywhere to be collision-free and self-describing ("compute my diff's structural blast radius"). It is implemented as pure orchestration of existing deterministic analyses (analyze_impact, select_tests, check_spec_drift which already folds in anchored-memory + ADR drift, and getChangedFiles) composed into a single conclusion-shaped briefing — no new structural computation, no LLM. The MCP tool is classified `conclusion` and kept out of the `minimal` preset. The git hook is advisory-by-default (exit 0); opt-in blocking for named high-risk patterns reads `.openlore/config.json` `blastRadius.block`. The multi-repo-federation cross-repo-consumers input is scoped out (federation not yet shipped) and documented as a no-op with a note.

**Consequences:** A new MCP tool `blast_radius` and CLI `openlore blast-radius` (with --install-hook, --hook, --json) ship; OpenLoreConfig gains an optional `blastRadius?: { block?: string[] }` field; a new advisory pre-commit hook block (marker `# openlore-blast-radius-hook`) installs alongside the decisions hook. Federation cross-repo consumers remain a documented gap until add-multi-repo-federation lands.
### confidenceBoundary response shape: categorical edge-basis + known-unknowable crossings + staleness, never a blended score

**Status:** Approved
**Date:** 2026-06-18
**ID:** 08e71184

Every conclusion tool (analyze_impact, find_path, find_dead_code, get_subgraph, select_tests, trace_execution_path, recall) carries a deterministic `confidenceBoundary` computed from data already present: edge `confidence`/`synthesizedBy` provenance for the basis, synthesized-edge reliance for known-unknowable crossings, and the project fingerprint + git diff for staleness. The shape is categorical labels and counts (directEdges, synthesizedEdges, synthesizedByRule, knownUnknowable[], staleness, complete) — never a blended confidence number and never an LLM call, preserving the north-star (c6d1ad07). It is additive metadata: a caller that ignores it sees today's answer unchanged.

**Consequences:** A new shared module src/core/services/mcp-handlers/confidence-boundary.ts owns the type and computation; seven conclusion handlers each spread a `confidenceBoundary` field into their response. analyze.ts's fingerprint.json gains an optional `commit` field (captured via git rev-parse at analyze time) so the staleness marker can name the build commit; staleness degrades gracefully (no commit / non-git repo → fingerprint-mismatch boolean without a commit name). `complete` is false whenever the computation leaned on a synthesized edge, crossed a known-unknowable boundary, or ran against a stale index — the answer-level NoFalseCompleteness contract.

### Confidence-boundary staleness uses git-diff against the build commit, not a fingerprint-hash recompute

**Status:** Approved
**Date:** 2026-06-18
**ID:** f0b7f99f

Comparing the analyze-time project fingerprint (whole-tree mtime+size hash) against a query-time recompute is unreliable: fixture dirs and mtime drift cause false-positive staleness on every answer, training agents to ignore the marker. Replaced with a deterministic git signal: staleness fires iff `git diff --name-only <buildCommit>` reports graph-relevant source files changed since the index was built. Non-git repos and indexes with no captured commit get NO staleness marker (silent rather than false-positive) — a deliberate honesty tradeoff. This supersedes the "fingerprint-mismatch boolean" degradation described in decision 08e71184 above.

**Consequences:** computeStaleness no longer calls computeProjectFingerprint; it reads the build commit from fingerprint.json and shells `git diff` (memoized 5s per dir). A pure buildStalenessMarker(commit, changedCount) holds the emit/silent logic and is unit-tested. The pre-existing fingerprint-includes-.openlore-live-cache bug that affects isCacheFresh is left untouched and flagged separately.
### Federation registry is a project-local index-of-indexes manifest

**Status:** Approved
**Date:** 2026-06-19
**ID:** bf5aff2d

Multi-repo federation needs a registry that references each repo's independently-built .openlore index without merging graphs. Store it project-local at .openlore/federation.json (hermetic, deterministic, co-located with the index) rather than ~/.openlore. Each entry is { name, path (absolute), fingerprint, schemaVersion, lastBuilt } sourced from the target repo's .openlore/analysis/fingerprint.json. The home repo (the one holding the registry) is implicitly in scope. Adding/removing a repo edits only the registry plus that repo's own local build — never a global rebuild.

**Consequences:** A new src/core/federation/ module owns registry load/save/add/remove/list. Federated queries load per-repo CachedContext lazily via readCachedContext on demand; no union graph is materialized. Remote (git-remote) repos and a global ~/.openlore registry are deferred to a follow-up.

### Spec-store binding resolves declared targets by name against the federation registry

**Status:** Approved
**Date:** 2026-06-21
**ID:** c6e36101

A spec-store binding adds an optional OpenLoreConfig.specStore block { name, path, targets[], references? } where targets/references are NAMES that must match entries already in the federation registry (.openlore/federation.json). Resolution and index-state reuse the federation registry verbatim (loadRegistry/listRepos/evaluateRepoState), so the binding adds no new index machinery — it is a thin declarative layer over the shipped index-of-indexes. The health check is read-only and returns conclusion-shaped findings with stable codes (store-path-missing, target-unresolved, target-missing, index-missing, index-stale, reference-missing); it never throws and never blocks. The MCP tool spec_store_status follows the federation_status precedent: present in the full TOOL_DEFINITIONS surface and additionally in the opt-in federation preset, kept out of minimal/navigation/memory.

**Consequences:** Using a spec-store binding requires the target repos to also be registered via `openlore federation add`; a declared name with no registry entry surfaces as a target-unresolved finding with a pasteable remediation rather than an error. Tool count rises 60→61, requiring updates to the count-guarded docs and the --preset help string. Future working-set and impact-certificate tools will extend this binding.

### Lean default MCP surface = navigation preset; the then-current full seventy-three-tool surface is opt-in via --preset full / --all-tools

**Status:** Superseded by c79ec7ca
**Date:** 2026-06-22
**ID:** a6c916ed

OpenLore exposed all seventy-three MCP tools by default (selectActiveTools with no selector returned allTools; install wired `openlore mcp` with no preset), contradicting both the Spec 14 agent-benchmark result (the net win comes specifically from `--preset navigation`, a ~10-tool graph-traversal surface) and the mcp-quality MinimizeToolSurface rule (schemas for uncalled tools are pure per-request overhead and degrade tool-selection accuracy). Invert the default: no selector now resolves to the lean default = the existing `navigation` preset verbatim (orient, search_code, get_subgraph, trace_execution_path, analyze_impact, suggest_insertion_points, get_function_skeleton, get_landmarks, get_map, find_path). The full TOOL_DEFINITIONS surface stays reachable via `--preset full` (alias `all`) or `--all-tools`. Governance/memory/verify/federation remain opt-in named presets, unchanged. Shared default/full preset names live in src/constants.ts so install adapters need not import the heavy MCP module.

**Consequences:** No tool is removed; --preset full restores prior behavior exactly. The default-installed surface no longer includes governance tools (record_decision, check_spec_drift, detect_changes) — agents relying on the decisions pre-commit-gate workflow should install with --preset full or governance preset; documented with a migration note. The tool-count doc guard asserts the documented default count against the lean preset and the full count against TOOL_DEFINITIONS.length. New tools added to the registry default to opt-in (absent from the lean default) unless an evidence-backed decision adds them.

### Harden lean-default selector contract: unified resolution, pointer parity, canonical normalization, clean error exit

**Status:** Approved
**Date:** 2026-06-22
**ID:** 5fdc9da7

Adversarial e2e on the default-to-lean-tool-surface change (a6c916ed) found four contract gaps: (1) The breadth pointer was gated on 'no selector at all', so `openlore install` (which wires `--preset navigation` explicitly) suppressed the pointer — installed agents got the lean surface but were never told breadth exists. Now both selectActiveTools and leanDefaultActive resolve through a single resolvePresetName() helper, and the pointer fires whenever the resolved surface is the lean default regardless of how it was reached. (2) `openlore mcp --preset <bad>` threw uncaught (exit 1 + stack trace); now exits 2 with a clean stderr message. (3) The cursor install adapter early-returned when its preset-independent .mdc was unchanged, skipping MCP wiring and silently ignoring preset switches on re-install; now falls through to MCP registration. (4) Selector vocabulary parity: serve accepts `full` as alias of `all`; install/connect accept `--all-tools`; the `all` alias normalizes to canonical `full` in wired args so .mcp.json never stores two strings for one surface.

**Consequences:** Single source of truth (resolvePresetName) means the active tool set and the breadth pointer can never disagree. Installed agents on the lean default reliably see the breadth pointer. Bad presets fail as CLI usage errors (exit 2, no stack). Cursor users can switch presets on re-install. `full`/`all`/`--all-tools` are interchangeable across mcp/serve/install/connect, always wired as canonical `full`.

### Install JSON format-preserving editor falls back to clean merged write on non-container managed parent

**Status:** Approved
**Date:** 2026-06-23
**ID:** 96f55beb

jsonc-parser modify() throws when indexing into a non-container parent (e.g. mcpServers is a string/number/null/array instead of an object). Since mergeEntries already coerces the non-object value to {} and produces the correct nextObject, serializeManaged wraps the format-preserving path in try/catch and falls back to JSON.stringify(nextObject) — the same fresh-write path used for unparseable files. This trades formatting preservation (only in the hostile case) for never crashing or half-installing.

**Consequences:** A malformed/hostile .mcp.json no longer crashes install mid-flight; the OpenLore server is wired correctly (exit 0) and existing content is reconstructed from the merged object. Formatting is preserved in every normal case; only the previously-crashing non-container-parent case loses byte-exact formatting.

### Serialize the prove scorecard as versioned, stable-keyed JSON

**Status:** Approved
**Date:** 2026-06-22
**ID:** 581a90bf

`openlore prove --json` is an external/CI contract; a schemaVersion + fixed key set lets tooling consume and gate on it, and a guard test keeps the keys from drifting. Reuses the existing Scorecard object from computeScorecard rather than a parallel shape.

**Consequences:** Adds a SerializedScorecard type + serializeScorecard() in scorecard.ts; the key set is asserted in tests; future fields append without breaking the version.

### Persist prove scorecards as dated, non-clobbering files under .openlore/prove/

**Status:** Approved
**Date:** 2026-06-22
**ID:** 670b5f0b

The honesty contract is "date-stamped and re-measured after each optimization phase"; persisting under .openlore/prove/prove-<ISO>.json makes results keepable and diffable on the user's own repo without clobbering prior runs.

**Consequences:** prove --save writes serialized scorecard + raw metrics; repeated saves on the same day get a uniqueness suffix; .openlore/prove/ is a new output dir under the existing .openlore root.

### Compute the prove --estimate arm as a deterministic graph-derived proxy, labeled never-measured

**Status:** Approved
**Date:** 2026-06-22
**ID:** 66feae62

An API-key-less first-touch user needs a real, honest signal. The estimate counts the distinct answer-bearing files the auto-derived orientation tasks span (from-scratch reads) versus one orient call, with a few named, documented assumption constants. It must never be presented as a measured agent run.

**Consequences:** Adds estimate.ts (pure, deterministic) producing WITH/WITHOUT Cells fed to computeScorecard with mode=estimate; renderers carry an unmistakable estimate label; assumptions are named constants, not hidden tuning.

### prove saveScorecard writes atomically (wx) and degrades fs errors instead of crashing

**Status:** Approved
**Date:** 2026-06-23
**ID:** dfe33d94

Round-3 adversarial QA found two saveScorecard defects: an existsSync-then-write loop raced under concurrency and silently overwrote a prior run (violating the documented non-clobber guarantee), and .openlore/prove existing as a file made mkdirSync throw an unhandled stack-trace crash that discarded the computed scorecard. Fix: pick the non-clobbering name atomically via O_CREAT|O_EXCL (writeFileSync flag wx), advancing the suffix on EEXIST; and wrap the save call so any filesystem error degrades to a clear stderr message + exit 1 while the scorecard is still printed.

**Consequences:** Concurrent --save calls never clobber; a filesystem failure never crashes the process. Docs (cli-reference, AGENT-BENCHMARKS, --json schema) aligned with shipped behavior. Refines the prove persistence decision (670b5f0b).

### Flip default MCP surface to the substrate (both-faces) preset

**Status:** Approved
**Date:** 2026-06-28
**ID:** c79ec7ca

Benchmark-cleared. The DefaultSurfaceRevealsAllFaces gate ran all three quantities and none regressed: (1) token economy — substrate ~4.5k tokens, +1.2k over navigation, within the ~10k tool-search threshold; (2) face coverage — substrate exposes navigate+change+remember+verify, navigation only navigate; (3) selection accuracy — substrate 90% vs navigation 80% on shared tool selection (no regression) and 100% vs 0% on governance, plus end-to-end task COMPLETION on the pinned real-repo corpus across TWO models (sonnet + haiku) on BOTH tiers: 100% correctness everywhere, substrate cheaper on 3 of 4 model×tier cells. The lean navigation default under-sold the substrate: agents installed the documented way never discovered recall/verify_claim/blast_radius.

**Consequences:** The out-of-box default install then exposed the substrate preset (navigation core + recall + verify_claim + blast_radius, thirteen tools) instead of navigation (10). No tool was removed; navigation remained a named preset and a one-flag reversible escape (--preset navigation). This reversed ADR-0022 (a6c916ed). The lean-default payload budget rose ~13.2KB to ~17.7KB. The BREADTH_POINTER described the substrate default and pointed to full/federation/navigation. Docs/guards were updated to the then-current thirteen-tool default.

### Share identifier tokenization through a dependency-light module

**Status:** Approved
**Date:** 2026-08-09
**ID:** b9a5481b

The injection relevance gate must use the same identifier-aware tokenization as BM25 while the Pi host must not import the analyzer-backed vector index. Extracting the pure tokenizer into a dependency-light module preserves one tokenization contract without loading analyzer dependencies.

**Consequences:** The vector index re-exports the tokenizer for compatibility, while injection and Pi consume the lightweight implementation directly.

### Reuse watcher repository-delta semantics for ancestor bundle catch-up

**Status:** Approved
**Date:** 2026-08-30
**ID:** fbf129f7

Clean ancestor bundle imports must apply Git changes through the same closure, rebinding, budget, and stale-region behavior as live watcher updates while keeping validation and diverged rebuild behavior unchanged.

**Consequences:** McpWatcher exposes a repository-scoped delta method that import invokes against validated staging; the shared boundary remains the watcher mutation lane and no second incremental algorithm is introduced.

### Settle repeat reads in a fast entry beside the CLI

**Status:** Auto-accepted (unreviewed)
**Date:** 2026-11-28
**ID:** 44f89618

The after-read hook fires on every Read; the CLI cold start is about 0.3 s, so a repeat read of a briefed file must not pay it. dist/cli/hook-read.js does not load the CLI or the graph (it reads the session record and the config), settles a repeat read (marks use, records the run) and hands a first touch to the CLI with the stdin it read. A second entry name is accepted by isOpenloreCliEntryPath so the guard, doctor and uninstall treat it as OpenLore's own.

**Consequences:** `openlore install` wires the `after-read` hook to `dist/cli/hook-read.js`, not `dist/cli/index.js`. A repeat read costs one Node start; without a built entry (an `npx` install) the read hook is not wired.

### Bound reads of untrusted daemon descriptors

**Status:** Auto-accepted (unreviewed)
**Date:** 2026-12-22
**ID:** 033b4e99

All daemon clients read repository-controlled serve.json before validating fields. Reuse the existing bounded nonblocking regular-file reader to refuse symlinks, special files, and oversized data before JSON parsing.

**Consequences:** Descriptors larger than 64 KiB or stored through a symlink are treated as absent. Healthy regular descriptors and compatibility checks retain their behavior.

> Decision pointer: 2040ad69 — "Confine implicit external helper lookup across subprocess wrappers" is recorded in `openspec/specs/mcp-security/spec.md`; it also affects this domain.
