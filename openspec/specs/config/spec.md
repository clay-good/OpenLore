# Config Specification

## Purpose

Handles reading, writing, and managing configuration files for both `.openlore/config.json` and
`openspec/config.yaml`, including directory structure setup and configuration merging.

## Requirements

### Requirement: Plugin local embedding runtime

The plugin launcher SHALL authorize installation of local embedding packages only when the
user-wide configuration selects the local provider. A project SHALL be able to disable inherited
embeddings with `embedding: null` or select a different provider. The launcher SHALL install
Transformers.js and platform-specific Sharp dependencies at the plugin lockfile versions in a
separate runtime, preserving an existing lean runtime during installation. A later launcher
invocation SHALL select the local runtime once ready. The plugin embedding skill SHALL explain
the package and model downloads and require consent before enabling them unless already authorized.

#### Scenario: Repository configuration alone does not authorize installation
- **GIVEN** a project selects local embeddings and the user-wide configuration does not
- **WHEN** the plugin launches
- **THEN** it uses the lean runtime without downloading the local embedding packages

#### Scenario: Keyword tools remain available during installation
- **GIVEN** user-wide local embeddings are enabled and the lean runtime is ready
- **WHEN** the local runtime is not yet installed
- **THEN** installation starts in the background while the lean runtime continues serving tools

#### Scenario: Project opts out
- **GIVEN** user-wide local embeddings are enabled and the project sets `embedding: null`
- **WHEN** the plugin launches
- **THEN** it selects the lean runtime without starting the local runtime installation

**Implementation**: `src/cli/commands/embed.ts`, `plugin/runtime/openlore.mjs`,
`plugin/skills/openlore-embeddings/SKILL.md`.


### Requirement: Readopenloreconfig

The system SHALL read the `.openlore/config.json` file from the specified root path and return its
parsed content as an `OpenLoreConfig` object.

#### Scenario: Config file exists
- **GIVEN** a root path containing a valid `.openlore/config.json`
- **WHEN** `readOpenLoreConfig` is called with that root path
- **THEN** the parsed `OpenLoreConfig` object is returned

#### Scenario: Config file missing
- **GIVEN** a root path with no `.openlore/config.json` and no user configuration
- **WHEN** `readOpenLoreConfig` is called with that root path
- **THEN** the absence is reported rather than a partially-parsed object

### Requirement: UserConfigurationDefaults

The CLI, MCP and Pi SHALL read user defaults from `~/.openlore/config.json`, or the path
selected by `OPENLORE_GLOBAL_CONFIG`, and merge project configuration over those defaults.
Object fields SHALL merge recursively; arrays, scalars and null SHALL replace inherited values.
An `embedding: null` override SHALL disable inherited embeddings and be removed from the effective typed config.
The CLI and MCP SHALL supply built-in required fields when user configuration is present.
An explicit CLI `--config` or API config path SHALL remain self-contained without user defaults.
Ordinary writes and existence checks SHALL remain scoped to the project or explicit target file.
Strict reads SHALL reject unreadable, malformed, non-object or schema-invalid configuration.
When a project changes the generation provider, it SHALL NOT inherit the prior provider's
model, compatibility endpoint or TLS override unless those fields are explicitly supplied.
A project `generation.model` without a project `generation.provider` SHALL belong to the built-in
provider and SHALL NOT pair with an inherited user provider.
When a project sets an endpoint (`baseUrl`, `apiBase`, `openaiCompatBaseUrl`) that differs from the
user value, that block SHALL NOT inherit the user `apiKey` or TLS override.
Read-modify-write commands SHALL read and write the project file alone, never the merged view.
Repository trust checks SHALL apply to project values only; a user-configured value is trusted.

#### Scenario: Global settings work without a project config

- **GIVEN** user configuration with generation and Pi settings and no project config
- **WHEN** CLI, MCP or Pi reads the project configuration
- **THEN** user settings are available without creating `.openlore/config.json` in the project

#### Scenario: Project fields override global defaults

- **GIVEN** a user generation provider and model and a project provider and model override
- **WHEN** configuration is read
- **THEN** the project provider and model are used together

#### Scenario: Init's built-in model does not override a user provider and model

- **GIVEN** a user generation provider and model and a project model with no provider
- **WHEN** configuration is read
- **THEN** the user provider and user model are used together

#### Scenario: Explicit configuration is exclusive

- **GIVEN** user defaults and an explicit CLI or API config path
- **WHEN** configuration is read or written
- **THEN** only the explicit file is used

#### Scenario: Malformed user defaults fail strict enforcement reads

- **GIVEN** malformed user configuration
- **WHEN** an enforcement surface reads configuration strictly
- **THEN** it rejects the read and identifies the malformed file

### Requirement: Writeopenspecconfig

The system SHALL write the provided `OpenSpecConfig` object to `openspec/config.yaml` in YAML
format, creating the enclosing directory structure if it does not already exist.

#### Scenario: Directory structure ensured on write
- **GIVEN** an `OpenSpecConfig` object and a root path whose `openspec/` directory does not yet exist
- **WHEN** `writeOpenSpecConfig` is called
- **THEN** the directory is created and `openspec/config.yaml` is written in YAML format

### Requirement: Mergeopenspecconfig

The system SHALL merge an existing `OpenSpecConfig` with new `openlore` metadata, preserving
existing values and updating only the `openlore` section.

#### Scenario: Existing values preserved on merge
- **GIVEN** an existing `OpenSpecConfig` with user-authored fields and new `openlore` metadata
- **WHEN** `mergeOpenSpecConfig` is called
- **THEN** only the `openlore` section is updated and all other existing values are preserved

### Requirement: SpecstoreBindingResolvesDeclaredTargetsByNameAgainstTheFederationRegistry

The system SHALL provide a declarative spec-store binding that resolves named targets against the federation registry and surfaces health findings as conclusion-shaped diagnostics without throwing or blocking.

> Decision recorded: c6e36101
> Date: 2026-06-21

#### Scenario: Binding health is conclusion-shaped and non-blocking

- **WHEN** the spec-store binding resolves its declared targets against the federation registry
- **THEN** health findings are surfaced as conclusion-shaped diagnostics and resolution never throws or blocks

### Requirement: FindingEnforcementPolicyDeclaration

> Status: Implemented (change: add-finding-enforcement-policy, 2026-06-23)

The system SHALL support an optional, additive `enforcement.policy` object in `.openlore/config.json`
that maps a stable governance finding **code** to exactly one enforcement class — `blocking`,
`advisory`, or `off`. The declaration SHALL be optional: an absent, empty, or malformed-but-recoverable
policy SHALL degrade to "no policy declared" (preserving current behavior) rather than throwing. An
unrecognized code in the policy SHALL be retained and SHALL produce a non-failing config finding rather
than an error, so a policy may name a code before its source ships.

#### Scenario: Absent policy preserves current behavior

- **GIVEN** a `.openlore/config.json` with no `enforcement.policy`
- **WHEN** the config is read
- **THEN** the parsed config reports no declared policy, and every finding source keeps its
  source-declared default enforcement

#### Scenario: A declared policy maps codes to classes

- **GIVEN** an `enforcement.policy` mapping `stale-decision-reference` to `blocking` and
  `surface-critical` to `advisory`
- **WHEN** the config is read
- **THEN** the parsed policy resolves those two codes to those two classes, and any code absent from the
  map resolves to its source-declared default

#### Scenario: An unknown code is retained, not rejected

- **GIVEN** an `enforcement.policy` naming a finding code that no installed source emits
- **WHEN** the config is read
- **THEN** the entry is retained and a non-failing config finding notes the unrecognized code, and the
  read does not throw

### Requirement: EnforcementClassResolutionIsDeterministicAndSeverityIndependent

> Status: Implemented (change: add-finding-enforcement-policy, 2026-06-23)

The system SHALL resolve a finding's enforcement class by a pure function of the finding's code, the
declared policy, and the finding's intrinsic severity, with a fixed, order-independent precedence: an
explicit `off` for the code wins over all other entries; otherwise an explicit `blocking` wins; otherwise
an explicit `advisory` wins; otherwise the source-declared default for that code applies. The resolver
SHALL NOT alter or derive the finding's severity — it decides enforcement class only. Identical inputs
SHALL produce identical output regardless of policy declaration order. The legacy per-surface
`blastRadius.block` / `impactCertificate.block` configs SHALL lower onto this policy as thin equivalents,
with a direct `enforcement.policy` entry always winning over inherited legacy sugar.

#### Scenario: Off silences a finding the source would otherwise block

- **GIVEN** a finding whose source default is `blocking`, and a policy mapping its code to `off`
- **WHEN** the enforcement class is resolved
- **THEN** the class is `off`, the finding's severity is unchanged, and the finding remains available as
  informational output

#### Scenario: Resolution is independent of declaration order

- **GIVEN** two policies with the same code→class entries declared in different orders
- **WHEN** the enforcement class is resolved for the same finding under each
- **THEN** both resolve to the identical class

### Requirement: KeywordIndexIsAFirstClassDefaultNotADegradedFallback

A keyword (BM25) search index SHALL be a first-class, supported retrieval mode and the default when no
embedding provider is configured. The absence of embeddings SHALL NOT be treated as an error or a
degraded fallback in configuration or messaging: structural correctness (the deterministic call graph,
blast radius, and drift) and lexical retrieval SHALL never depend on embeddings being present. The
configuration SHALL make embeddings an optional ranking upgrade, not a prerequisite for a working
index.

An *unconfigured* keyword index and a *configured but unrealized* semantic index SHALL be
distinguished wherever the system reports its retrieval state. The first is the default and SHALL NOT
be reported as a problem. The second — a resolvable embedding provider whose vectors are absent from
the index — SHALL be reported as a finding naming the unrealized expectation and its remedy, because
the operator asked for something that did not happen. This distinction SHALL NOT reframe the keyword
index itself as degraded in either case.

> Implemented by `make-embeddings-zero-config` (2026-06-23). Provider selection is centralised in
> `src/core/analyzer/embedder.ts` (`resolveEmbedder`); a null result is the keyword default, never an
> error. `VectorIndex`/`SpecVectorIndex` are typed to the `Embedder` interface and the BM25-only path
> (`hasEmbeddings:false` + `_bm25Only`) is reported as the named `keyword` mode.

#### Scenario: A repository with no embedding configuration has a fully working index

- **GIVEN** a repository with no `embedding` configuration and no `EMBED_*` environment variables
- **WHEN** the index is built
- **THEN** a first-class keyword index is produced and structural and lexical queries work, with no
  error and no degraded-fallback framing

#### Scenario: A configured provider whose vectors are absent is a finding

- **GIVEN** a repository whose `embedding` configuration or `EMBED_*` environment resolves a provider
- **AND** an index that carries no vectors
- **WHEN** the system reports its retrieval state
- **THEN** a finding states that the configured provider is unrealized in the current index and names
  the remedy, while the keyword results themselves are still described as a first-class mode

#### Scenario: The two causes are never conflated

- **GIVEN** two repositories serving keyword results — one with no provider configured, one with a
  configured provider whose vectors are absent
- **WHEN** each reports its retrieval state
- **THEN** the reported cause differs, and only the second carries a finding

### Requirement: LocalEmbedderIsAZeroConfigOptInUpgrade

The configuration SHALL support an opt-in local embedding provider that requires no external endpoint
and no API key, selectable via the existing `embedding` block (for example `embedding.provider:
"local"`). When selected, embeddings SHALL be produced on-device from a pinned, pre-trained model whose
weights are lazily downloaded and cached on first use. The existing remote OpenAI-compatible provider
(`embedding.baseUrl` / `embedding.model` / `embedding.apiKey` and the `EMBED_*` environment variables)
SHALL remain fully supported and unchanged. Both providers SHALL implement the same embedding contract
so the index is agnostic to the embedder source.

> Implemented by `make-embeddings-zero-config` (2026-06-23). `LocalEmbeddingService`
> (`src/core/analyzer/local-embedding-service.ts`) implements `Embedder` via the optional, lazily
> imported `@huggingface/transformers` (pinned `Xenova/all-MiniLM-L6-v2`, cached under
> `~/.openlore/models`). The package is an optionalDependency; if absent, `embed()` throws an
> actionable install hint and the keyword index keeps working.

#### Scenario: Local provider needs neither endpoint nor key

- **GIVEN** a configuration selecting the local embedding provider
- **WHEN** the index is built
- **THEN** semantic embeddings are produced on-device, without any external endpoint or API key, using
  a cached local model

#### Scenario: Remote provider still works unchanged

- **GIVEN** a configuration with `embedding.baseUrl` and `embedding.model` set (or the `EMBED_*`
  environment variables)
- **WHEN** the index is built
- **THEN** embeddings are produced via the remote OpenAI-compatible endpoint exactly as before

### Requirement: ConfigUnknownKeysAreDisclosed

Reading `.openlore/config.json` SHALL validate the parsed object against a deterministic schema
derived from the `OpenLoreConfig` type, with a CI completeness test binding the validator to the
type so a new config field cannot ship unvalidated. An unknown key SHALL produce a warning naming
the key and, where a known key is within a small edit distance, a did-you-mean suggestion; a
type-mismatched value SHALL produce a warning naming the expected shape. Findings SHALL surface on
CLI config reads (deduplicated per process) and in `openlore doctor`. Validation SHALL never be a
hard failure: an unrecognized key — including one written by a newer OpenLore — is disclosed and
then ignored, so a newer config under an older openlore degrades gracefully rather than crashing.

#### Scenario: A typo'd key is disclosed, not silently dropped

- **GIVEN** a config containing `pancResponse` instead of `panicResponse`
- **WHEN** the config is read by a CLI command
- **THEN** a warning names `pancResponse` as unknown and suggests `panicResponse`
- **AND** behavior otherwise proceeds with defaults, as today

#### Scenario: A valid config stays silent

- **GIVEN** a config using only known keys with correctly-typed values
- **WHEN** the config is read
- **THEN** no validation warning is emitted and behavior is unchanged

#### Scenario: A newer config degrades gracefully

- **GIVEN** a config containing a key introduced by a newer OpenLore version
- **WHEN** an older openlore reads it
- **THEN** the key is disclosed as unknown (possibly from a newer version) and ignored; the read
  succeeds

#### Scenario: The validator cannot drift from the type

- **GIVEN** a field added to `OpenLoreConfig` with no corresponding validator entry
- **WHEN** CI runs the completeness test
- **THEN** the test fails, naming the unbound field

### Requirement: ConfigVersionIsChecked

The `version` stamp written into `.openlore/config.json` SHALL be read back and acted on: the
stamp SHALL be bumped whenever the config schema changes; a config with an older stamp SHALL be
deterministically migrated where a migration is defined and otherwise explicitly reported (naming
the writing version and the affected fields); a config with a newer stamp SHALL be disclosed as
newer and read with the graceful-degradation behavior. Version handling SHALL never hard-fail a
read.

#### Scenario: An older config is migrated or reported

- **GIVEN** a config whose version stamp predates a schema change
- **WHEN** the config is read
- **THEN** a defined migration is applied deterministically, or the skew is explicitly reported
  with the recovery guidance — never silently misread

#### Scenario: A newer stamp is disclosed

- **GIVEN** a config whose version stamp is newer than the running openlore knows
- **WHEN** the config is read
- **THEN** the skew is disclosed and unknown content is ignored gracefully; the read succeeds

### Requirement: EnforceRepositorySecretRedactionAtSharedToolDispatch

This domain SHALL conform to the canonical statement of decision `2d0457b5`, which lives in the
`mcp-security` domain — see [mcp-security/spec.md](../mcp-security/spec.md).

#### Scenario: The canonical statement governs

- **GIVEN** decision `2d0457b5` recorded in the `mcp-security` domain
- **WHEN** this domain's behavior touches that decision's surface
- **THEN** it satisfies the canonical requirement as stated in [mcp-security/spec.md](../mcp-security/spec.md)

> Decision pointer: 2d0457b5 — "Enforce repository secret redaction at shared tool dispatch" is recorded in `openspec/specs/mcp-security/spec.md`; it also affects this domain.

### Requirement: RequiredConfigSectionsAreValidatedAsRequired

The configuration schema SHALL distinguish a section that is absent from one that is present and
malformed, and SHALL report a missing required section as a finding naming the key and the remedy. A
section the schema marks required SHALL be one the code may dereference; a section the code tolerates
being absent SHALL NOT be marked required. The two SHALL be kept in agreement by a check that fails
when they drift, so "required by the schema" and "dereferenced unconditionally by the code" cannot
diverge silently.

#### Scenario: An empty config is diagnosed, not blessed

- **GIVEN** a `.openlore/config.json` containing `{}`
- **WHEN** the configuration is validated
- **THEN** a finding names each missing required section and how to restore it

#### Scenario: An optional section may be absent without a finding

- **GIVEN** a config omitting a section the code reads defensively
- **WHEN** the configuration is validated
- **THEN** no finding is produced for that section

#### Scenario: Schema and code cannot drift

- **GIVEN** a section marked required in the schema
- **WHEN** the drift check runs
- **THEN** it passes only while the code dereferences that section unconditionally, and fails if
  either side changes without the other

### Requirement: DeclaredFieldsAreTypeCheckedOrNotClaimed

Every field the schema declares SHALL be type-checked against its declared type. A field the
validator does not check SHALL NOT be counted toward any claim that the configuration is well-typed.
A validation summary SHALL describe only what was actually verified.

#### Scenario: A wrong scalar type is reported

- **GIVEN** a config setting a numeric field to a string, such as `analysis.maxFiles: "lots"`
- **WHEN** the configuration is validated
- **THEN** a finding names the key, the declared type, and the type received

#### Scenario: Unchecked fields are not counted as verified

- **GIVEN** a schema containing a field the validator cannot check
- **WHEN** the configuration is validated and reported
- **THEN** the report does not describe that field as verified

### Requirement: ConfigReadsFailWithAttributableErrors

A read of configuration that encounters a missing or malformed section SHALL produce an error
attributing the failure to the configuration file and the offending key, with a remedy. A raw
runtime `TypeError` naming an internal property SHALL NOT be the user-visible failure for a
configuration problem.

#### Scenario: A missing section produces an attributable error

- **GIVEN** a config missing the section a command requires
- **WHEN** that command runs
- **THEN** the error names `.openlore/config.json`, the missing key, and the remedy
- **AND** the message contains no internal property-access text such as `Cannot read properties of undefined`

### Requirement: PreviouslyWrittenConfigsRemainReadable

The system SHALL read every frozen configuration accepted by an earlier supported release. A newly
required field SHALL be backfilled only when its schema rule explicitly marks the canonical default
as upgrade-safe. The reader SHALL add that value in memory before validation, warn with the exact
field and value, preserve every user-supplied setting, and leave the file unchanged. Present but
invalid values, missing legacy-required fields, and hand-truncated required sections SHALL remain
validation errors. Schema compatibility metadata and `getDefaultConfig` SHALL be checked together,
and immutable release fixtures SHALL catch unmarked additions, renames, and type narrowing.

#### Scenario: A pre-2.2 generation section receives the canonical domains default

- **GIVEN** a valid older config whose customized `generation` section has no `domains` field
- **WHEN** `readOpenLoreConfig` reads the file
- **THEN** the returned config contains `generation.domains: "auto"`
- **AND** the custom provider, model, endpoint, exclusions, and embedding settings are preserved
- **AND** a warning names the in-memory default while the config file remains unchanged

#### Scenario: An invalid present value is not replaced

- **GIVEN** a config whose `generation.domains` is present with an invalid type
- **WHEN** `readOpenLoreConfig` validates the file
- **THEN** the read fails with an attributable error naming `generation.domains`

#### Scenario: A truncated strict section is not repaired

- **GIVEN** a config whose `analysis` section omits its legacy-required fields
- **WHEN** `readOpenLoreConfig` validates the file
- **THEN** the read fails with attributable errors for the missing analysis fields
- **AND** canonical defaults are not used to conceal the malformed section

#### Scenario: Upgrade-safe fields have canonical values

- **GIVEN** a schema field marked as safe to backfill during an upgrade
- **WHEN** the schema-evolution guard runs
- **THEN** it fails unless `getDefaultConfig` supplies a value for that field

#### Scenario: Historical fixtures remain immutable and readable

- **GIVEN** frozen default and customized configurations from supported release lines
- **WHEN** the current reader loads the compatibility corpus
- **THEN** every fixture loads without changing its bytes
- **AND** a package version change fails the corpus guard until that release adds a fixture

#### Scenario: Configuration producers write the current required field

- **GIVEN** the Pi configuration wizard creates a new config or edits a legacy config without domains
- **WHEN** it saves the generation section
- **THEN** it writes `generation.domains: "auto"`
- **AND** an existing explicit string or string-array domain selection is preserved

### Requirement: WorkspaceShardOverridesAreBoundedAndUnambiguous

The optional `workspace.shards` configuration SHALL replace manifest detection with named,
repository-relative shard roots. Names and normalized roots SHALL be non-empty and unique, the
implicit `root` name SHALL be reserved, and configured or detected declarations SHALL be bounded.
Invalid configuration SHALL be refused rather than silently renamed or widened.

#### Scenario: Duplicate configured names are refused

- **GIVEN** two configured shards with the same name
- **WHEN** configuration is validated
- **THEN** validation reports a fatal finding naming the duplicate field

#### Scenario: Repository-owned declarations are bounded

- **GIVEN** a manifest or configuration exceeds the workspace pattern or shard limit
- **WHEN** shards are detected
- **THEN** analysis stops with a bounded error before performing unbounded glob expansion

### Requirement: AutoInitOptOutKey

`.openlore/config.json` SHALL support an optional `autoInit: boolean` key (default `true`).
When `false`, no background auto-initialization (cold-start bootstrap or any successor
background repair trigger) runs for that repository; explicit commands (`openlore analyze`,
`openlore install`) are unaffected. The key SHALL be listed by the feature inventory
(`openlore features`) with its active state and the snippet to change it, and SHALL remain
optional — zero required config keys is preserved.

#### Scenario: Opt-out is respected and visible

- **GIVEN** `autoInit: false` in a repo's `.openlore/config.json`
- **WHEN** the user runs `openlore features`
- **THEN** auto-init is listed as disabled for this repo with the snippet to re-enable it,
  and no background build has run

### Requirement: TlsOptOutVariablesAreSurfaceScopedAndDocumented

The configuration surface SHALL document each per-surface TLS certificate-verification opt-out
variable alongside the certificate-authority mechanism that is preferred over it; the scope rule
(one variable per network surface, no union switch) is stated in
`openspec/specs/operator-tls-trust/spec.md` (`TlsOptOutIsScopedToOneSurfaceWithNoUnionSwitch`).

#### Scenario: Each surface has its own documented variable

- **GIVEN** the documented environment-variable contract
- **WHEN** an operator looks for how to reach an endpoint with a self-signed certificate
- **THEN** they find a variable scoped to that surface alone, and the preferred
  certificate-authority alternative described alongside it

### Requirement: HalfConfiguredRemoteEmbeddingIsDisclosed

A remote embedding endpoint requires both its base URL and its model name. When exactly one of
them is supplied, the system SHALL disclose the incomplete configuration rather than proceed
silently, and SHALL continue serving the keyword index.

The disclosure SHALL name the missing variable. It SHALL NOT describe the keyword index as a
degraded fallback, which would contradict
`KeywordIndexIsAFirstClassDefaultNotADegradedFallback`.

#### Scenario: A base URL with no model name is reported

- **GIVEN** an environment supplying the remote embedding base URL but not the model name
- **WHEN** the embedding provider is resolved
- **THEN** a message names the missing model variable, and the keyword index serves queries

#### Scenario: A fully unconfigured environment stays silent

- **GIVEN** an environment supplying neither variable
- **WHEN** the embedding provider is resolved
- **THEN** no message is emitted, because that is the ordinary default rather than a mistake

### Requirement: RetrievalUpgradeHintsAreForHumans

Responses read by an agent SHALL report the served retrieval mode without advice to change it. A
suggestion to enable semantic embeddings SHALL appear only on human-facing surfaces (`openlore
status`, `openlore doctor`), and SHALL NOT appear when keyword mode is the configured default and
working.

#### Scenario: A keyword answer carries no upgrade advice

- **GIVEN** a repository on the default keyword index
- **WHEN** `orient` answers
- **THEN** the response reports `retrievalMode` and contains no suggestion to run `openlore embed`

### Requirement: LocalSemanticIsBuiltInTheBackgroundWhenItMeasurablyHelps

Local semantic vectors SHALL be built by default only after a recorded retrieval benchmark shows a
recall@5 gain of at least 5 points over keyword-with-vocabulary retrieval, with no regression on any
corpus. When enabled, the keyword index SHALL be served first and vectors added in the background;
answers SHALL report `local-semantic` only once vectors for the current generation exist. A missing
package or model SHALL leave keyword serving with no error.

#### Scenario: Semantic arrives without waiting

- **GIVEN** a new repository, local semantic enabled by default, and the optional package present
- **WHEN** the first `orient` call runs after the keyword index is published
- **THEN** it answers in keyword mode at once, and a later call after the vector pass answers in
  `local-semantic` mode

#### Scenario: No measured win, no default

- **GIVEN** a benchmark result below the threshold
- **WHEN** a repository is auto-initialized
- **THEN** no vectors are built and the keyword index is the served default

### Requirement: AnExplicitKeywordChoiceAlwaysWins

An explicit opt-out (`embedding.provider: "none"`, `openlore embed --off`, or `--no-embed`) SHALL
always win over the background semantic default.

#### Scenario: An opted-out repository builds no vectors

- **GIVEN** a repository with `embedding.provider: "none"`
- **WHEN** it is auto-initialized or repaired
- **THEN** no vectors are built and answers report keyword mode

### Requirement: SourceDefaultsNeverBlock

Every code in the finding-code registry SHALL declare the source default class `advisory`. A
finding SHALL resolve to `blocking` or `frozen` only when the repository's `enforcement.policy`, or
the legacy `block` sugar that lowers onto it, names its code. A repository with a declared policy
SHALL get the same class as before for every code the policy names. A CI test SHALL guard the
registry.

#### Scenario: No policy means no block

- **GIVEN** a repository with no `enforcement.policy` and a corpus reference that does not resolve
- **WHEN** `openlore enforce --hook` runs
- **THEN** the `corpus-reference-unresolved` finding is reported as advisory and the command does not fail the commit

#### Scenario: A declared policy still blocks

- **GIVEN** an `enforcement.policy` that maps `corpus-reference-unresolved` to `blocking`
- **WHEN** `openlore enforce --hook` runs on the same repository
- **THEN** the finding is blocking and the commit fails

#### Scenario: The registry cannot regress

- **GIVEN** a new finding code registered with the default class `blocking`
- **WHEN** the registry test runs in CI
- **THEN** the test fails and names the code

### Requirement: FileSelectionLanesAreIndependentAndBackwardCompatible

Optional file-selection policy SHALL distinguish structural indexing, live watching and embedding.
An omitted lane SHALL retain existing behavior, and absence of the new policy SHALL preserve
existing configuration semantics. Embedding selection SHALL be a subset of the authorized index
corpus. An indexing exception SHALL NOT implicitly open live watching or embedding. A changed
non-watched input SHALL NOT continue to be represented as proven fresh.

#### Scenario: Existing configs keep their selection behavior
- **GIVEN** a supported config without file-selection lane policies
- **WHEN** it is read by the new runtime
- **THEN** existing include/exclude, ignore, embedding and source-count behavior remains unchanged

#### Scenario: An analysis-only exception stays out of other lanes
- **GIVEN** an authorized generated-source exception included for indexing but excluded from watching and embedding
- **WHEN** lane consumers resolve the path
- **THEN** only indexing admits it and later freshness reporting accounts for its non-watched status

#### Scenario: A policy attempts to embed an excluded source
- **GIVEN** a path excluded from the authorized index corpus
- **WHEN** a candidate policy requests embeddings for that path
- **THEN** validation rejects the conflicting policy without reading it through a separate embedding path

### Requirement: AssistantPoliciesPreserveExplicitChoicesAndBoundaries

Policy resolution SHALL apply host confinement, protected exclusions and existing trust boundaries
before repository rules. It SHALL retain effective config-layer precedence, existing explicit
operator choices and inherited opt-outs. Assistant-owned rules SHALL NOT silently override
user-maintained legacy or lane settings. Acceptance reasons SHALL be retained, but repository
ownership or approval metadata SHALL NOT be treated as a capability grant.

#### Scenario: A suggested include crosses a protected boundary
- **GIVEN** a host-protected excluded subtree
- **WHEN** the assistant proposes a rule including it
- **THEN** the rule is blocked in every lane and no repository-written approval field bypasses protection

#### Scenario: A plan conflicts with an existing exclusion
- **GIVEN** an explicit user-maintained exclusion
- **WHEN** a recommendation would admit matching files
- **THEN** the conflict and affected scope are surfaced for an authorized decision rather than silently replacing that exclusion

#### Scenario: A nested negation cannot reopen a pruned parent for watching
- **GIVEN** a watch-excluded directory containing a nested file re-inclusion rule
- **WHEN** watch policy is resolved
- **THEN** the parent remains pruned before descendant watches are allocated

### Requirement: AssistantConfigWritesPreserveLayersAndRecoverability

Configuration publication SHALL preserve unknown fields, raw-layer ownership and explicit config
paths. It SHALL not serialize merged user defaults or credentials into a project file, replace
malformed config with defaults, or edit unrelated Git/host settings. It SHALL use confined,
serialized, crash-recoverable publication with versioned schema validation and expected revisions.
Unsupported policy semantics SHALL be refused rather than silently ignored as effective.

#### Scenario: A project plan inherits user-wide embedding settings
- **GIVEN** credentials and embedding settings supplied by a user-wide layer
- **WHEN** a project watch policy is published
- **THEN** only the authorized project fields change and inherited settings are not copied into the file

#### Scenario: A host selected an explicit config path
- **GIVEN** a trusted host selected a config file other than the default project location
- **WHEN** a preview and apply target that configuration
- **THEN** the actual target is disclosed and the default config file is not edited as a substitute

#### Scenario: Publication is interrupted
- **GIVEN** a configuration operation with a durable recovery journal
- **WHEN** publication is interrupted and later retried
- **THEN** recovery precedes revision checking and no runtime effect is blindly replayed

#### Scenario: An old runtime cannot implement lane semantics
- **GIVEN** a selected runtime that lacks the proposed policy version
- **WHEN** the assistant previews application
- **THEN** it reports unsupported capability instead of claiming those policies will be enforced

### Requirement: SpecRootIsOptionalAndAdrFoldersAreConfigurable

`openspecPath` SHALL be an optional configuration key. A configuration without it SHALL validate
with no finding, and first run SHALL NOT write it unless an OpenSpec corpus was detected or the user
gave a path. A configuration that has it SHALL be read as before. The optional key `adrPaths` SHALL
name extra folders, inside the repository, that are read for decision records; OpenLore SHALL NOT
write to them.

#### Scenario: A config with no spec root is valid

- **GIVEN** a `.openlore/config.json` with no `openspecPath`
- **WHEN** the configuration is validated
- **THEN** no finding is produced for that key

#### Scenario: An existing config keeps working

- **GIVEN** a configuration written by an earlier version with `openspecPath: "./openspec"`
- **WHEN** it is read
- **THEN** the spec root resolves as it did before

#### Scenario: An ADR folder outside the repository is refused

- **GIVEN** `adrPaths: ["../other-repo/docs/adr"]`
- **WHEN** the configuration is validated
- **THEN** a finding names the key and the path, and that folder is not read

## Technical Notes

- Compatibility schema and normalization: `src/core/services/config-schema.ts`,
  `src/core/services/config-manager.ts`
- Frozen corpus: `src/core/services/fixtures/configs/`
- Secondary config producer: `src/pi/extension.ts`
- Shared user/project layers: `src/utils/config-layers.ts`
- Direct layered readers: `src/cli/commands/doctor.ts`, `src/core/services/cold-start-bootstrap.ts`

## Decisions

### Spec-store binding resolves declared targets by name against the federation registry

**Status:** Approved
**Date:** 2026-06-21
**ID:** c6e36101

A spec-store binding adds an optional OpenLoreConfig.specStore block { name, path, targets[], references? } where targets/references are NAMES that must match entries already in the federation registry (.openlore/federation.json). Resolution and index-state reuse the federation registry verbatim (loadRegistry/listRepos/evaluateRepoState), so the binding adds no new index machinery — it is a thin declarative layer over the shipped index-of-indexes. The health check is read-only and returns conclusion-shaped findings with stable codes (store-path-missing, target-unresolved, target-missing, index-missing, index-stale, reference-missing); it never throws and never blocks. The MCP tool spec_store_status follows the federation_status precedent: present in the full TOOL_DEFINITIONS surface and additionally in the opt-in federation preset, kept out of minimal/navigation/memory.

**Consequences:** Using a spec-store binding requires the target repos to also be registered via `openlore federation add`; a declared name with no registry entry surfaces as a target-unresolved finding with a pasteable remediation rather than an error. Tool count rises 60→61, requiring updates to the count-guarded docs and the --preset help string. Future working-set and impact-certificate tools will extend this binding.
