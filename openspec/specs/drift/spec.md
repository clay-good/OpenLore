# Drift Specification

> Source files: src/core/drift/git-diff.ts, src/core/drift/spec-mapper.ts, src/core/drift/drift-detector.ts, src/types/index.ts, src/core/decisions/memory-store.ts, src/core/services/mcp-handlers/memory.ts, src/core/services/mcp-handlers/orient.ts, src/core/services/tool-dispatch.ts, src/cli/commands/mcp.ts, src/core/services/mcp-handlers/reversals.ts, src/core/services/config-manager.ts, src/core/services/mcp-handlers/spec-store.ts, src/cli/commands/spec-store.ts, src/core/services/mcp-handlers/tool-contract.ts, src/core/services/mcp-handlers/live-data/tool-driver.ts, src/cli/install/index.ts, src/cli/install/adapters/claude-code.ts, src/cli/install/adapters/cursor.ts, src/cli/commands/connect.ts, src/constants.ts, src/cli/commands/serve.ts, src/cli/install/install.test.ts, src/cli/commands/mcp-presets.test.ts

## Purpose

Detects and analyzes specification drift between code changes and documentation.

## Entities

### GitDiffOptions

[PARTIAL SPEC — file too large to fully analyze (2 parts)] Configuration options for generating git
diffs

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| rootPath | string | Root directory of the git repository |
| baseRef | string | Git reference to compare against |
| pathFilter | string[] | Optional paths to include in the diff |
| includeUnstaged | boolean | Whether to include unstaged changes |

### GitDiffResult

[PARTIAL SPEC — file too large to fully analyze (2 parts)] Result of a git diff operation

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| resolvedBase | string | The actual base reference used |
| files | ChangedFile[] | List of changed files |
| hasUnstagedChanges | boolean | Whether unstaged changes were included |
| currentBranch | string | Name of the current git branch |

**Relationships:**

- contains ChangedFile (GitDiffResult contains multiple ChangedFile entries)

### ChangedFile

[PARTIAL SPEC — file too large to fully analyze (2 parts)] Represents a file that has changed in a
git repository

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| path | string | Path to the file |
| status | string | Change status (added, modified, deleted, renamed) |
| oldPath | string | Original path if file was renamed |
| isTest | boolean | Whether the file is a test file |
| isConfig | boolean | Whether the file is a configuration file |
| isGenerated | boolean | Whether the file is generated |
| extension | string | File extension |

### SpecMapping

Represents the mapping between a domain and its associated source files and specifications.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| domain | string | The domain name |
| specPath | string | Path to the specification file |
| declaredSourceFiles | string[] | Source files explicitly declared in the spec header |
| inferredSourceFiles | string[] | Source files inferred from the spec content |
| allSourceFiles | string[] | Combined list of declared and inferred source files |
| requirements | string[] | List of requirements extracted from the spec |
| entities | string[] | List of entities extracted from the spec |

### SpecMap

Represents the bidirectional mapping between domains and source files.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| byDomain | Map<string, SpecMapping> | Mapping from domain names to their specifications |
| byFile | Map<string, string[]> | Mapping from source files to their associated domains |
| domainCount | number | Number of domains in the mapping |
| totalMappedFiles | number | Total number of source files mapped |

**Relationships:**

- contains SpecMapping (SpecMap contains multiple SpecMapping instances)

### RepoStructureDomain

Represents a domain in the repository structure.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| name | string | The domain name |
| files | string[] | List of files associated with the domain |
| suggestedSpecPath | string | Suggested path for the specification file |

## Requirements

### Requirement: GitDiffOptionsValidation

The system SHALL validate GitDiffOptions according to these rules:
- rootPath must be a valid directory path
- baseRef must be a valid git reference or 'auto'
- includeUnstaged must be a boolean

#### Scenario: ConfigureGitDiffWithPathFilter
- **GIVEN** A git repository with multiple files
- **WHEN** GitDiffOptions is created with pathFilter
- **THEN** Only files matching the pathFilter are included in the diff

### Requirement: GitDiffResultValidation

The system SHALL validate GitDiffResult according to these rules:
- resolvedBase must be a valid git reference
- files must be an array of ChangedFile objects
- hasUnstagedChanges must be a boolean
- currentBranch must be a string

#### Scenario: GetDiffResultWithUnstagedChanges
- **GIVEN** A git repository with unstaged changes
- **WHEN** GitDiffResult is generated with includeUnstaged=true
- **THEN** The result includes both staged and unstaged changes

### Requirement: ChangedFileValidation

The system SHALL validate ChangedFile according to these rules:
- path must be a valid file path
- status must be one of: added, modified, deleted, renamed
- oldPath must be a valid file path if status is 'renamed'
- isTest, isConfig, isGenerated must be booleans
- extension must be a string

#### Scenario: ClassifyATestFile
- **GIVEN** A file with a test-related path or extension
- **WHEN** classifyFile() is called
- **THEN** The file is marked as isTest=true

### Requirement: Getchangedfiles

The system SHALL retrieves the list of changed files between the base reference and the current state of the repository.

#### Scenario: ValidGitDiff
- **GIVEN** A valid git repository with changes between the base reference and the current state
- **WHEN** getChangedFiles is called
- **THEN** The list of changed files is returned along with the resolved base reference, unstaged changes
status, and current branch

#### Scenario: InvalidGitRepository
- **GIVEN** An invalid git repository path
- **WHEN** getChangedFiles is called
- **THEN** no error is thrown and the result lists no changed files

#### Scenario: GetFileDiff
- **GIVEN** A Git repository with changes between the working tree and a base reference
- **WHEN** getFileDiff() is called with a file path and base reference
- **THEN** The unified diff content for the specified file is returned, truncated if necessary

### Requirement: Isgitrepository

The system SHALL checks if the given path is a valid git repository.

#### Scenario: ValidGitRepository
- **GIVEN** A valid git repository path
- **WHEN** isGitRepository is called
- **THEN** True is returned

#### Scenario: InvalidGitRepository
- **GIVEN** An invalid git repository path
- **WHEN** isGitRepository is called
- **THEN** False is returned

### Requirement: Getcurrentbranch

The system SHALL retrieves the current branch name of the git repository.

#### Scenario: ValidGitRepository
- **GIVEN** A valid git repository with a current branch
- **WHEN** getCurrentBranch is called
- **THEN** The current branch name is returned

#### Scenario: InvalidGitRepository
- **GIVEN** An invalid git repository path
- **WHEN** getCurrentBranch is called
- **THEN** the string `unknown` is returned and no error is thrown

### Requirement: Validategitref

The system SHALL validates a user-supplied git reference to prevent unexpected git argument injection.

#### Scenario: ValidGitReference
- **GIVEN** A valid git reference
- **WHEN** validateGitRef is called
- **THEN** No error is thrown

#### Scenario: InvalidGitReference
- **GIVEN** An invalid git reference
- **WHEN** validateGitRef is called
- **THEN** An error is thrown indicating the reference is invalid

### Requirement: Resolvebaseref

The system SHALL resolve a base reference, falling back through `main`, `master`,
`refs/remotes/origin/HEAD`, `origin/main`, `origin/master`, `HEAD~1`, and last the empty-tree SHA.

#### Scenario: ValidPreferredReference
- **GIVEN** A valid preferred reference
- **WHEN** resolveBaseRef is called
- **THEN** The preferred reference is returned

#### Scenario: InvalidPreferredReference
- **GIVEN** An invalid preferred reference
- **WHEN** resolveBaseRef is called
- **THEN** The fallback reference is returned

#### Scenario: SingleCommitRepository
- **GIVEN** a single-commit repository with none of the named fallback refs
- **WHEN** resolveBaseRef is called with `auto`
- **THEN** the empty-tree SHA is returned

### Requirement: Classifyfile

The system SHALL classifies a file path as test, config, generated, or other.

#### Scenario: TestFile
- **GIVEN** A file path that matches a test pattern
- **WHEN** classifyFile is called
- **THEN** The file is classified as a test file

#### Scenario: ConfigFile
- **GIVEN** A file path that matches a config pattern
- **WHEN** classifyFile is called
- **THEN** The file is classified as a config file

#### Scenario: GeneratedFile
- **GIVEN** A file path that matches a generated pattern
- **WHEN** classifyFile is called
- **THEN** The file is classified as a generated file

### Requirement: Isskippablefile

The system SHALL checks if a file is a skippable binary/lock file.

#### Scenario: SkippableFile
- **GIVEN** A file path that matches a skippable pattern
- **WHEN** isSkippableFile is called
- **THEN** True is returned

#### Scenario: NonSkippableFile
- **GIVEN** A file path that does not match a skippable pattern
- **WHEN** isSkippableFile is called
- **THEN** False is returned

### Requirement: Parsespecheader

The system SHALL extracts source file references and generation date from a spec file header.

#### Scenario: ValidHeaderWithSourceFiles
- **GIVEN** Spec content with 'Source files:' line
- **WHEN** parseSpecHeader is called
- **THEN** Returns array of source files and null date if not present

#### Scenario: HeaderWithGenerationDate
- **GIVEN** Spec content with 'Generated on' line
- **WHEN** parseSpecHeader is called
- **THEN** Returns the parsed date string

### Requirement: Parsespecreferences

The system SHALL extracts file references, requirements, and entities from a spec file body.

#### Scenario: SpecWithImplementationBlock
- **GIVEN** Spec content with 'Implementation:' section
- **WHEN** parseSpecReferences is called
- **THEN** Returns files referenced in implementation block

#### Scenario: SpecWithRequirements
- **GIVEN** Spec content with 'Requirement:' headings
- **WHEN** parseSpecReferences is called
- **THEN** Returns array of requirement names

### Requirement: Inferdomainfrompath

The system SHALL attempts to infer a domain name from a file path based on known domains.

#### Scenario: MatchingDomainInPath
- **GIVEN** File path containing a known domain
- **WHEN** inferDomainFromPath is called
- **THEN** Returns the matching domain name

#### Scenario: NoMatchingDomain
- **GIVEN** File path with no known domains
- **WHEN** inferDomainFromPath is called
- **THEN** Returns null

### Requirement: Buildspecmap

The system SHALL builds a bidirectional map between spec domains and source files.

#### Scenario: ValidSpecsDirectory
- **GIVEN** Directory with valid spec files
- **WHEN** buildSpecMap is called
- **THEN** Returns populated SpecMap with domain and file mappings

#### Scenario: MissingSpecsDirectory
- **GIVEN** Non-existent specs directory
- **WHEN** buildSpecMap is called
- **THEN** Returns empty SpecMap

### Requirement: Getspeccontent

The system SHALL loads and truncates spec content for a given domain.

#### Scenario: ExistingDomain
- **GIVEN** Domain exists in specMap
- **WHEN** getSpecContent is called
- **THEN** Returns truncated spec content

#### Scenario: NonExistentDomain
- **GIVEN** Domain not in specMap
- **WHEN** getSpecContent is called
- **THEN** Returns null

### Requirement: Isspecrelevantchange

The system SHALL determines if a changed file is relevant for spec drift detection.

#### Scenario: RelevantChange
- **GIVEN** A changed source file that is not a test, generated, documentation, or spec file
- **WHEN** isSpecRelevantChange is called
- **THEN** Returns true

#### Scenario: IrrelevantChange
- **GIVEN** A file under the spec directory, or a test or generated file
- **WHEN** isSpecRelevantChange is called
- **THEN** Returns false

### Requirement: Computeseverity

The system SHALL computes severity based on issue kind and change magnitude.

#### Scenario: HighSeverity
- **GIVEN** A high-value file with significant changes
- **WHEN** computeSeverity is called
- **THEN** Returns high severity

#### Scenario: LowSeverity
- **GIVEN** A low-value file with minor changes
- **WHEN** computeSeverity is called
- **THEN** Returns low severity

### Requirement: Extractchangedspecdomains

The system SHALL extracts domain names whose specs were also changed in this changeset.

#### Scenario: DomainsExtracted
- **GIVEN** Changed files that include spec files
- **WHEN** extractChangedSpecDomains is called
- **THEN** Returns a set of domain names

#### Scenario: NoDomainsExtracted
- **GIVEN** No spec files were changed
- **WHEN** extractChangedSpecDomains is called
- **THEN** Returns an empty set

### Requirement: Detectgaps

The system SHALL detects gaps: code changed in a domain but spec wasn't updated.

#### Scenario: GapsDetected
- **GIVEN** Code changes in a domain without corresponding spec updates
- **WHEN** detectGaps is called
- **THEN** Returns an array of drift issues

#### Scenario: NoGapsDetected
- **GIVEN** All code changes have corresponding spec updates
- **WHEN** detectGaps is called
- **THEN** Returns an empty array

### Requirement: Detectstalespecs

The system SHALL detects stale specs: spec references files that were deleted or heavily modified.

#### Scenario: StaleSpecsDetected
- **GIVEN** Specs reference deleted or heavily modified files
- **WHEN** detectStaleSpecs is called
- **THEN** Returns an array of drift issues

#### Scenario: NoStaleSpecsDetected
- **GIVEN** All specs reference existing and unchanged files
- **WHEN** detectStaleSpecs is called
- **THEN** Returns an empty array

### Requirement: Detectuncoveredfiles

The system SHALL detects uncovered files: new files that don't map to any spec domain.

#### Scenario: UncoveredFilesDetected
- **GIVEN** New files that don't map to any spec domain
- **WHEN** detectUncoveredFiles is called
- **THEN** Returns an array of drift issues

#### Scenario: NoUncoveredFilesDetected
- **GIVEN** All new files map to spec domains
- **WHEN** detectUncoveredFiles is called
- **THEN** Returns an empty array

### Requirement: Detectorphanedspecs

The system SHALL detects orphaned specs: spec declares source files that don't exist on disk.

#### Scenario: OrphanedSpecsDetected
- **GIVEN** Specs reference non-existent files
- **WHEN** detectOrphanedSpecs is called
- **THEN** Returns a promise resolving to an array of drift issues

#### Scenario: NoOrphanedSpecsDetected
- **GIVEN** All specs reference existing files
- **WHEN** detectOrphanedSpecs is called
- **THEN** Returns a promise resolving to an empty array

### Requirement: Extractchangedadrids

The system SHALL extracts adr ids that were changed in this changeset.

#### Scenario: AdrIdsExtracted
- **GIVEN** Changed files that include ADR files
- **WHEN** extractChangedADRIds is called
- **THEN** Returns a set of ADR IDs

#### Scenario: NoAdrIdsExtracted
- **GIVEN** No ADR files were changed
- **WHEN** extractChangedADRIds is called
- **THEN** Returns an empty set

### Requirement: Detectadrgaps

The system SHALL detects adr gaps: code changed in a domain referenced by an adr.

#### Scenario: AdrGapsDetected
- **GIVEN** Code changes in a domain referenced by an ADR
- **WHEN** detectADRGaps is called
- **THEN** Returns an array of drift issues

#### Scenario: NoAdrGapsDetected
- **GIVEN** No code changes in domains referenced by ADRs
- **WHEN** detectADRGaps is called
- **THEN** Returns an empty array

### Requirement: Detectadrorphaned

The system SHALL detects orphaned adrs: adr references domains that no longer exist in specs.

#### Scenario: OrphanedAdrsDetected
- **GIVEN** ADRs reference non-existent domains
- **WHEN** detectADROrphaned is called
- **THEN** Returns an array of drift issues

#### Scenario: NoOrphanedAdrsDetected
- **GIVEN** All ADRs reference existing domains
- **WHEN** detectADROrphaned is called
- **THEN** Returns an empty array

### Requirement: Enhancegapswithllm

The system SHALL post-processes gap issues using an llm to determine if code changes are significant enough to update specs.

#### Scenario: GapsEnhanced
- **GIVEN** Gap issues that can be validated by LLM
- **WHEN** enhanceGapsWithLLM is called
- **THEN** Returns an array of enhanced drift issues

#### Scenario: NoGapsEnhanced
- **GIVEN** No gap issues that can be validated by LLM
- **WHEN** enhanceGapsWithLLM is called
- **THEN** Returns the original array of drift issues

### Requirement: Detectdrift

The system SHALL runs all drift detection algorithms and produces a combined result.

#### Scenario: DriftDetected
- **GIVEN** Code changes that introduce drift
- **WHEN** detectDrift is called
- **THEN** Returns a promise resolving to a drift result with issues

#### Scenario: NoDriftDetected
- **GIVEN** Code changes that don't introduce drift
- **WHEN** detectDrift is called
- **THEN** Returns a promise resolving to a drift result without issues

### Requirement: ChangedFilePathsAreUnquoted

Changed-file detection SHALL return literal repo-relative paths for every changed file regardless
of filename encoding: the `git diff` invocations feeding it (`--name-status` and `--numstat`)
SHALL disable git path quoting so a non-ASCII filename is never rendered as a quoted
octal-escaped string. Downstream consumers of the changed-file set (drift detection, structural
diff, blast radius, impact certificates, diff-scoped test selection) MUST receive such files as
ordinary members of the set — a quietly smaller result presented as complete is a defect, not a
degraded mode.

#### Scenario: A changed non-ASCII file appears in the diff set

- **GIVEN** a branch that modifies `src/café.ts`
- **WHEN** changed-file detection runs against the base ref
- **THEN** the changed-file set contains `src/café.ts` (status and line stats attached), and
  drift/blast-radius consumers see the file — it is not dropped by a failed path join

#### Scenario: Rename records survive unquoted

- **GIVEN** a commit renaming `src/café.ts` to `src/cafe.ts`
- **WHEN** `--name-status` output is parsed
- **THEN** both old and new paths are literal and the rename is recorded with the correct pair

### Requirement: UncommittedChangesCarryRealLineCounts

When drift detection includes staged or working-tree changes in its changeset, the system SHALL
compute real addition/deletion line counts for those changes (via `git diff --cached --numstat`
and `git diff --numstat`, merged per path with the commit-range numstat) and SHALL derive issue
severity and issue messages from those real counts. A staged or working-tree change SHALL NOT be
silently assigned zero additions and deletions, and drift output SHALL NOT report "+0/-0 lines"
for a file whose diff is non-empty.

#### Scenario: A staged change crosses the severity threshold

- **GIVEN** a 40-line staged (uncommitted) change to a spec-mapped source file
- **WHEN** `openlore drift` runs with unstaged/staged changes included
- **THEN** the gap issue reports the real added/removed line counts
- **AND** its severity is computed from those counts (`warning` at > 5 changed lines), not `info`

#### Scenario: The pre-commit drift hook can block on the commit being made

- **GIVEN** the installed drift hook running `openlore drift --fail-on warning`
- **AND** a staged change large enough that its real line counts meet the warning threshold
- **WHEN** the hook runs at commit time
- **THEN** the drift check fails the threshold and the hook blocks, because severity saw the
  real counts of the very changes being committed

#### Scenario: Staged and working-tree edits to the same file merge

- **GIVEN** a file with both staged and unstaged modifications
- **WHEN** the changeset is built
- **THEN** the file's reported counts are the per-path merge of both diffs, never zero

### Requirement: ADRIdentityIsNormalizedAcrossDriftDetection

The system SHALL apply one canonical ADR id normalization to both sides of ADR drift detection —
the ids extracted from changed ADR files and the ids keyed in the ADR map — so that zero-padded
and unpadded forms of the same ADR ("ADR-23", "ADR-023", "ADR-0023") compare equal. Updating an
ADR file in the same changeset as code in one of its related domains SHALL suppress the
`adr-gap` issue for that ADR.

#### Scenario: Updating a zero-padded ADR alongside governed code suppresses adr-gap

- **GIVEN** `openspec/decisions/adr-0023-*.md` whose header reads `# ADR-0023: ...`
- **AND** a changeset containing both that ADR file and a code change in one of its related
  domains
- **WHEN** ADR drift detection runs
- **THEN** no `adr-gap` issue is reported for ADR-0023

#### Scenario: Code changed without the ADR still reports the gap

- **GIVEN** a code change in a domain related to an ADR that is not in the changeset
- **WHEN** ADR drift detection runs
- **THEN** the `adr-gap` issue is reported for that ADR, exactly as before

#### Scenario: Both halves are tested in one format

- **GIVEN** the unit tests for ADR extraction and adr-gap suppression
- **WHEN** they exercise the pipeline
- **THEN** the id format produced by extraction is the id format consumed by suppression, so a
  format mismatch between the halves cannot pass the suite

### Requirement: GitRepositoryDetectionIsWorkTreeAware

The system SHALL detect "is a git repository" by asking git whether the path is inside a work
tree, not by testing for a `.git` entry at the analyzed root. For an analyzed directory that is
inside a repository but not at its root, every git-derived signal (churn, coupling, provenance,
structural diff) SHALL either operate correctly — with file paths re-framed between the
repository root and the analyzed root — or return an explicit disclosed boundary stating that
git-derived signals are unavailable below the repository root. A silent empty result SHALL never
stand in for either outcome.

#### Scenario: A monorepo package directory is recognized as a repository

- **GIVEN** an analyzed directory at `repo/packages/foo` inside a git repository
- **WHEN** repository detection runs
- **THEN** the directory is recognized as inside a git work tree

#### Scenario: Below-root analysis is correct or disclosed, never silent-empty

- **GIVEN** a below-root analyzed directory and a request for churn or provenance
- **WHEN** the git-derived signal is computed
- **THEN** either the paths are re-framed and the signal is populated
- **OR** the response discloses that git-derived signals are unavailable below the repository root
- **AND** no empty result is returned without that disclosure

#### Scenario: structural_diff does not refuse a real repository

- **GIVEN** `structural_diff` invoked on a below-root directory of a git repository
- **WHEN** the handler validates its input
- **THEN** it does not return "Not a git repository"

#### Scenario: Worktrees and submodules keep passing

- **GIVEN** a git worktree or submodule checkout (where `.git` is a file)
- **WHEN** repository detection runs
- **THEN** the directory is recognized as a git repository

### Requirement: DriftLoadsBackwardCompatibleConfiguration

The drift command SHALL use the shared normalized configuration read boundary. A config written by
an earlier release that omits a newly required nested field with a canonical default SHALL NOT stop
static drift detection, and the command SHALL preserve the user's config file and explicit values.

#### Scenario: Older config does not block drift analysis

- **GIVEN** a previously valid config whose existing generation section omits a newly required field
  supplied by the canonical defaults
- **WHEN** `openlore drift` loads its configuration
- **THEN** drift analysis proceeds with the in-memory default and the config file remains unchanged

### Requirement: DriftTruncationCarriesAReceipt

When drift detection analyzes fewer changed files than the changeset contains (a `maxFiles`
cap), the result SHALL disclose the truncation in machine-readable fields — the count of files
analyzed and the count omitted — in every output shape: the MCP `check_spec_drift` response, the
CLI JSON output, the programmatic `openloreDrift()` result, and any tool that composes the drift result (e.g. `blast_radius`, which SHALL
surface a non-zero omitted count as a caveat). Per-file counts in the result (such as
spec-relevant files) SHALL be documented as computed over the analyzed subset, and a
no-drift conclusion over a truncated changeset SHALL never be presented without the receipt.
All receipt counts SHALL be non-negative integers, `totalChangedFiles` SHALL equal
`analyzedFiles + filesOmitted`, and `specRelevantFiles` SHALL be no greater than
`analyzedFiles`.

#### Scenario: A capped changeset is disclosed in JSON

- **GIVEN** a changeset of 150 changed files and the default cap of 100
- **WHEN** `check_spec_drift` (or `openlore drift --json`) runs
- **THEN** the result reports 100 files analyzed and 50 omitted
- **AND** the total-changed-files figure and the analyzed-subset figures no longer contradict
  each other

#### Scenario: blast_radius inherits the receipt, not the blind spot

- **GIVEN** a `blast_radius` briefing whose composed drift check was truncated
- **WHEN** the briefing is returned
- **THEN** it carries a caveat naming the omitted-file count rather than presenting the drift
  conclusion as computed over the full changeset

#### Scenario: An uncapped run carries no noise

- **GIVEN** a changeset smaller than the cap
- **WHEN** drift detection runs
- **THEN** the omitted count is zero and no truncation caveat is emitted

#### Scenario: Receipt boundaries remain coherent

- **GIVEN** changesets containing zero files, fewer than the cap, exactly the cap, and more than
  the cap
- **WHEN** drift detection runs through the CLI, MCP, or programmatic API
- **THEN** every result satisfies the receipt count invariants
- **AND** only the over-cap result reports omitted files

### Requirement: CorpusIntentDeltaIsReviewedBetweenRefs

The system SHALL review changes to the governance corpus between two references and report, as
registered findings, the deterministic ways the corpus's declared intent was weakened. The rules
SHALL be a closed, source-declared table over the parsed requirement and scenario structure, and
SHALL cover at minimum: a requirement's strongest normative keyword dropping a rank; a requirement
losing scenarios; a requirement disappearing; a measurable clause present in the base text being
absent from the head text of the same requirement; a disclosed-boundary clause being deleted; a
decision's status regressing without a recorded superseder; and a change delta whose target
requirement disappeared.

Every comparison SHALL be structural. The system SHALL NOT use a similarity model, an embedding, a
language model, or any scoring heuristic to decide whether intent was weakened. Where a requirement
may have been renamed, the system SHALL match continuity by exact name first and by an identical
scenario set second; when neither matches, the change SHALL be reported as a removal and SHALL NOT
be presented as a rename.

The review SHALL conclude with a verdict of either review-recommended or no-review-needed, and when
review is recommended SHALL list each reason as the finding that produced it. The system SHALL NOT
emit a numeric score, weighted severity, ranking, or confidence value for a corpus change. Findings
SHALL default to the advisory enforcement class and SHALL become blocking only through the
operator's enforcement policy.

Base and head revisions SHALL be materialized read-only: the review SHALL NOT create a worktree,
perform a checkout, or mutate the repository index or `HEAD`, so that concurrent runs and a
developer's working tree are unaffected. The review SHALL be deterministic and offline: the same
two corpus states SHALL produce a byte-identical finding list and verdict, with no clock, no
randomness, and no network in the path.

#### Scenario: A weakened normative keyword is caught

- **GIVEN** a requirement stating `The system SHALL reject the request`
- **WHEN** the head revision states `The system SHOULD reject the request`
- **THEN** a `corpus-normative-weakened` finding names the requirement and both keywords
- **AND** the verdict is review-recommended, citing that finding as a reason

#### Scenario: A deleted scenario is caught even though the requirement still validates

- **GIVEN** a requirement with three scenarios in the base revision
- **WHEN** the head revision keeps the requirement with one scenario
- **THEN** a `corpus-scenario-removed` finding names the requirement and the removed scenarios
- **AND** the finding is emitted even though the head requirement passes structural validation

#### Scenario: A measurable clause replaced by vague prose is caught

- **GIVEN** a requirement whose base text names a numeric threshold with a unit
- **WHEN** the head text of the same requirement no longer contains that measurable clause
- **THEN** a `corpus-specificity-lost` finding names the requirement and the clause that
  disappeared

#### Scenario: An unmatched rename is reported as a removal, not guessed

- **GIVEN** a requirement present in the base revision and absent in the head revision
- **AND** no head requirement shares its name or its exact scenario set
- **WHEN** the review runs
- **THEN** a `corpus-requirement-removed` finding is emitted
- **AND** no rename is asserted

#### Scenario: An unchanged corpus needs no review

- **GIVEN** two references whose corpus artifacts are byte-identical
- **WHEN** the review runs
- **THEN** no findings are emitted and the verdict is no-review-needed

#### Scenario: Review never mutates the repository

- **GIVEN** a review invoked against a base reference while the working tree holds uncommitted
  changes
- **WHEN** the review runs
- **THEN** the working tree, index, and `HEAD` are unchanged afterwards
- **AND** a second review running concurrently produces the same result

#### Scenario: Findings stay advisory until an operator says otherwise

- **GIVEN** a corpus change producing intent findings under the default policy
- **WHEN** the enforcement gate runs
- **THEN** the findings are reported and the gate does not fail
- **AND** promoting a finding code to the blocking class in the operator's policy makes that code,
  and only that code, fail the gate

### Requirement: MemoryFindingsFollowTheScopeUnderReview

When drift detection runs with a scope — a diff, an explicit changed-file set, or a file pattern — memory staleness findings SHALL enumerate only anchors whose files intersect that scope. Out-of-scope drifted anchors SHALL be reported as a count with the reason `out-of-scope`, never as individual findings. An unscoped run SHALL keep repository-wide enumeration.

Scoping SHALL NOT change any verdict: an anchor's freshness is computed the same way whether it is enumerated or counted.

#### Scenario: A scoped run does not enumerate untouched anchors

- **GIVEN** seventeen drifted anchors of which two are anchored to files in the current diff
- **WHEN** drift runs scoped to that diff
- **THEN** the two in-scope anchors are enumerated and the remaining fifteen appear only as an out-of-scope count

#### Scenario: An unscoped run is unchanged

- **GIVEN** the same repository
- **WHEN** drift runs with no scope
- **THEN** every drifted anchor is enumerated as it is today

### Requirement: DriftInspectionDoesNotMutateAnchoredRecords

Drift detection SHALL NOT modify decision or memory stores. An orphaned anchor SHALL remain a finding on repeated runs unless an explicit lifecycle operation changes the record. A committed deletion or rename on the branch under review SHALL NOT permanently change how that record is treated on another branch.

This read-only guarantee SHALL apply equally to uncommitted changes, committed branch-local changes, and repositories without resolvable history.

#### Scenario: Branch-local deletion remains an observation

- **GIVEN** a decision anchored to a file deleted on the branch under review
- **WHEN** drift runs twice
- **THEN** both runs report the same orphaned finding and the decision store remains byte-for-byte unchanged

#### Scenario: Returning to the base branch restores the current verdict

- **GIVEN** an anchored file renamed or deleted only on a review branch
- **WHEN** the caller returns to the base branch and refreshes analysis
- **THEN** the original record is evaluated against that branch without any persisted disposition from the review branch

## Sub-components

### Sub-component: UseGitCommitAncestryForBitemporalMemoryValidityValidfromcommitDeterministicNoLlm

#### Requirement: UseGitCommitAncestryForBitemporalMemoryValidityValidfromcommitDeterministicNoLlm

The canonical statement of this decision lives in the `analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md) (decision `48771c59`).
### Sub-component: ExcludeSupersededDecisionsFromAuthoritativeRecallViaOneSharedSupersessionPredicate

#### Requirement: ExcludeSupersededDecisionsFromAuthoritativeRecallViaOneSharedSupersessionPredicate

The canonical statement of this decision lives in the `mcp-handlers` domain — see [mcp-handlers/spec.md](../mcp-handlers/spec.md) (decision `6c32e6c6`).

### Sub-component: FlipDefaultMcpSurfaceToTheSubstrateBothfacesPreset

#### Requirement: FlipDefaultMcpSurfaceToTheSubstrateBothfacesPreset

The canonical statement of this decision lives in the `analyzer` domain — see [analyzer/spec.md](../analyzer/spec.md) (decision `c79ec7ca`).

## Technical Notes

- Default configuration reads share user/project layering with the CLI and MCP through
  `src/core/services/config-manager.ts`; explicit config paths remain self-contained.

- **Implementation**: `src/core/drift/git-diff.ts, src/core/drift/spec-mapper.ts, src/core/drift/drift-detector.ts`
- **Dependencies**: node:child_process, node:fs/promises, node:path, node:util, ChangedFile, logger, DIFF_MAX_CHARS, fs/promises, path, SpecMap, ADRMap, LLMProvider, DriftIssue, DriftResult, DriftDetectorOptions

## Decisions

### Use git commit ancestry for bitemporal memory validity (validFromCommit); deterministic, no LLM

**Status:** Approved
**Date:** 2026-06-18
**ID:** 48771c59

Memory records gain optional validFromCommit (HEAD SHA at record time), invalidatedAt, invalidatedByCommit, supersedes, and a closed-set type. asOf/changedSince recall resolve a commit-ish to a SHA and use `git merge-base --is-ancestor` for valid-time comparison rather than wall-clock timestamps, so history is reproducible for a fixed repo state with no LLM and no tuning constant. Supersession is an explicit caller act (remember gains supersedes), reusing the decisions supersedes semantics. Contradiction is a deterministic set intersection over resolved symbol anchors (unreconciled), surfaced in recall and orient. Dedup keys memory identity on hash(content+resolved anchors) instead of hash(content+timestamp). All fields additive/optional so legacy stores load without migration.

**Consequences:** recall/orient gain an opt-in git subprocess path only when asOf/changedSince is supplied (common path unchanged). New capability rides recall/remember params — no new tool, default and minimal surfaces unchanged. makeMemoryId signature changes from (content, recordedAt) to (content, anchors).

### Exclude superseded decisions from authoritative recall via one shared supersession predicate

**Status:** Approved
**Date:** 2026-06-19
**ID:** 6c32e6c6

A decision superseded by another (via record_decision with supersedes) remained draft/approved/verified until LLM consolidation flipped it to rejected — which never runs without an API key. This caused orient.pendingDecisions and recall authoritative to serve the superseded decision as current context while simultaneously surfacing it as a do-not-repeat reversal. Fix: a single shared predicate supersededDecisionIds() (where a superseder counts unless it is itself rejected/phantom, preserving the original if the supersession is declined) is used by both collectReversals (warn side) and the authoritative filter in orient.ts and memory.ts (exclude side), ensuring the two surfaces can never disagree, including in the pre-consolidation window.

**Consequences:** A superseded-but-still-active decision is now withheld from pendingDecisions/recall authoritative and surfaced only under reversals. The superseding decision stays authoritative. No LLM consolidation required for supersession to take effect.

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

### Flip default MCP surface to the substrate (both-faces) preset

**Status:** Approved
**Date:** 2026-06-28
**ID:** c79ec7ca

Benchmark-cleared. The DefaultSurfaceRevealsAllFaces gate ran all three quantities and none regressed: (1) token economy — substrate ~4.5k tokens, +1.2k over navigation, within the ~10k tool-search threshold; (2) face coverage — substrate exposes navigate+change+remember+verify, navigation only navigate; (3) selection accuracy — substrate 90% vs navigation 80% on shared tool selection (no regression) and 100% vs 0% on governance, plus end-to-end task COMPLETION on the pinned real-repo corpus across TWO models (sonnet + haiku) on BOTH tiers: 100% correctness everywhere, substrate cheaper on 3 of 4 model×tier cells. The lean navigation default under-sold the substrate: agents installed the documented way never discovered recall/verify_claim/blast_radius.

**Consequences:** The out-of-box default install now exposes the substrate preset (navigation core + recall + verify_claim + blast_radius, 13 tools) instead of navigation (10). No tool removed; navigation stays a named preset and is a one-flag reversible escape (--preset navigation). Reverses ADR-0022 (a6c916ed). Lean-default payload budget rises ~13.2KB to ~17.7KB. The BREADTH_POINTER now describes the substrate default and points to full/federation/navigation. Docs/guards updated to the 13-tool default.

> Decision pointer: 84eb98ed — "Scope cold-read repair to active repository hosts" is recorded in `openspec/specs/mcp-handlers/spec.md`; it also affects this domain.

> Decision pointer: e8a8b597 — "Carry the analyzed project root into local CLI provider execution" is recorded in `openspec/specs/llm/spec.md`; it also affects this domain.
