# Verifier Specification

> Source files: src/core/verifier/verification-engine.ts

## Purpose

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Verifies the accuracy of OpenSpec
specifications against the actual codebase by analyzing file purposes, imports, exports, and
requirement coverage.

## Entities

### VerificationCandidate

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Represents a file candidate for
verification in the system.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| path | string | Relative path of the file |
| absolutePath | string | Absolute path of the file |
| domain | string | Domain the file belongs to |
| usedInGeneration | boolean | Whether the file was used in generation |
| complexity | number | Complexity score of the file |
| lines | number | Number of lines in the file |
| imports | number | Number of imports in the file |
| exports | number | Number of exports in the file |

### FilePrediction

[PARTIAL SPEC — file too large to fully analyze (3 parts)] LLM prediction for a file's purpose and
structure.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| predictedPurpose | string | Predicted purpose of the file |
| predictedImports | string[] | Predicted imports of the file |
| predictedExports | string[] | Predicted exports of the file |
| predictedLogic | string[] | Predicted logic patterns in the file |
| relatedRequirements | string[] | Requirements related to the file |
| confidence | number | Confidence score of the prediction |
| reasoning | string | Reasoning behind the prediction |

### PurposeMatch

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Result of matching predicted purpose with
actual purpose.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| predicted | string | Predicted purpose |
| actual | string | Actual purpose |
| similarity | number | Similarity score between predicted and actual |

### SetMatch

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Result of matching predicted and actual
sets (imports/exports).

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| predicted | string[] | Predicted set |
| actual | string[] | Actual set |
| precision | number | Precision score |
| recall | number | Recall score |
| f1Score | number | F1 score |

### RequirementCoverage

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Analysis of requirement coverage for a
file.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| relatedRequirements | string[] | Requirements related to the file |
| actuallyImplements | string[] | Requirements actually implemented by the file |
| coverage | number | Coverage score |

### VerificationResult

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Result of verification for a single file.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| filePath | string | Path of the verified file |
| domain | string | Domain of the file |
| purposeMatch | PurposeMatch | Purpose match result |
| importMatch | SetMatch | Import match result |
| exportMatch | SetMatch | Export match result |
| requirementCoverage | RequirementCoverage | Requirement coverage analysis |
| overallScore | number | Overall score of the verification |
| llmConfidence | number | Confidence score from LLM |
| feedback | string[] | Feedback on the verification |

### DomainBreakdown

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Breakdown of verification results by
domain.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| domain | string | Domain name |
| specPath | string | Path to the specification |
| filesVerified | number | Number of files verified |
| averageScore | number | Average score of the domain |
| weakestArea | string | Weakest area in the domain |

### SuggestedImprovement

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Suggested improvement for a domain.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| domain | string | Domain name |
| issue | string | Issue identified |
| suggestion | string | Suggested improvement |

### VerificationReport

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Complete verification report for the
system.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| timestamp | string | Timestamp of the report |
| specVersion | string | Version of the specification |
| sampledFiles | number | Number of files sampled |
| passedFiles | number | Number of files passed |
| overallConfidence | number | Overall confidence score |
| domainBreakdown | DomainBreakdown[] | Breakdown by domain |
| commonGaps | string[] | Common gaps identified |
| recommendation | string | Recommendation for the system |
| suggestedImprovements | SuggestedImprovement[] | Suggested improvements |
| results | VerificationResult[] | Verification results |

### VerificationEngineOptions

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Options for the verification engine.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| rootPath | string | Root directory of the project |
| openspecPath | string | Path to openspec directory |
| outputDir | string | Output directory for reports |
| minComplexity | number | Minimum complexity (lines) for candidate files |
| maxComplexity | number | Maximum complexity (lines) for candidate files |
| filesPerDomain | number | Number of files to sample per domain |
| passThreshold | number | Passing threshold for overall score |
| generationContext | string[] | Files used in generation (to exclude) |

### LoadedSpec

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Loaded specification content.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| domain | string | Domain of the specification |
| path | string | Path to the specification |
| content | string | Content of the specification |

### SpecVerificationEngine

[PARTIAL SPEC — file too large to fully analyze (3 parts)] Engine that verifies whether generated
specifications accurately describe the codebase by using the specs to predict code behavior and
comparing against actual files.

**Properties:**

| Name | Type | Description |
|------|------|-------------|
| llm | LLMService | Service for interacting with a language model |
| options | Required<VerificationEngineOptions> | Configuration options for the verification engine |
| specs | LoadedSpec[] | Array of loaded specifications |
| fileDomainMap | Map<string, string> | Mapping of file paths to their respective domains |
| parser | ImportExportParser | Parser for analyzing import and export statements in files |

**Relationships:**

- uses LLMService (The verification engine uses an LLM service to generate predictions)
- uses ImportExportParser (The verification engine uses an import/export parser to analyze file contents)
- uses DependencyGraphResult (The verification engine uses a dependency graph to select verification candidates)

## Requirements

### Requirement: SpecVerificationEngineValidation

The system SHALL validate SpecVerificationEngine according to these rules:
- Specs must be loaded before verification can be performed
- Verification candidates must be selected before verification can be performed
- Overall score must be calculated before generating a report

#### Scenario: VerifySpecifications
- **GIVEN** A codebase with specifications and a dependency graph
- **WHEN** verify() is called with the dependency graph and spec version
- **THEN** Specifications are verified against the codebase and a verification report is generated
- **AND** Specs are loaded
- **AND** File domain mapping is loaded
- **AND** Verification candidates are selected
- **AND** Each candidate file is verified
- **AND** A verification report is generated and saved

#### Scenario: LoadSpecifications
- **GIVEN** A directory containing specifications
- **WHEN** loadSpecs() is called
- **THEN** Specifications are loaded from the directory
- **AND** Each specification file is read and parsed
- **AND** Specifications are stored in the specs array

#### Scenario: LoadFileDomainMapping
- **GIVEN** A file containing file domain mappings
- **WHEN** loadFileDomainMap() is called
- **THEN** File domain mappings are loaded from the file
- **AND** The file is read and parsed
- **AND** Mappings are stored in the fileDomainMap

#### Scenario: SelectVerificationCandidates
- **GIVEN** A dependency graph and loaded specifications
- **WHEN** selectCandidates() is called with the dependency graph
- **THEN** Verification candidates are selected based on complexity and domain
- **AND** Files are grouped by domain
- **AND** Files are sorted by connectivity
- **AND** Files are selected up to the filesPerDomain limit

#### Scenario: VerifyAFile
- **GIVEN** A verification candidate file
- **WHEN** verifyFile() is called with the candidate
- **THEN** The file is verified against its specification
- **AND** A prediction is generated from the LLM
- **AND** The file content is analyzed
- **AND** The prediction is compared to the actual file content
- **AND** An overall score is calculated
- **AND** Feedback is generated for gaps

#### Scenario: GenerateAVerificationReport
- **GIVEN** Verification results and spec version
- **WHEN** generateReport() is called with the results and spec version
- **THEN** A verification report is generated
- **AND** Passed files are counted
- **AND** Overall confidence is calculated
- **AND** Domain breakdown is generated
- **AND** Common gaps are identified
- **AND** Recommendation is generated
- **AND** Suggested improvements are generated

#### Scenario: SaveAVerificationReport
- **GIVEN** A verification report
- **WHEN** saveReport() is called with the report
- **THEN** The report is saved to the output directory
- **AND** The output directory is created if it doesn't exist
- **AND** The report is saved as JSON and Markdown files

### Requirement: Loadspecs

The system SHALL load every `<openspec>/specs/<domain>/spec.md` before verification, and SHALL refuse to verify when no spec is loaded.

#### Scenario: ValidOpenspecDirectory
- **GIVEN** A directory containing OpenSpec files
- **WHEN** verify is called
- **THEN** every domain spec is loaded before candidates are verified

#### Scenario: InvalidOpenspecDirectory
- **GIVEN** A directory without OpenSpec spec files
- **WHEN** verify is called
- **THEN** it throws `No specs found to verify against`

### Requirement: Selectcandidates

The system SHALL select files in the codebase that are candidates for verification based on complexity and domain, skipping files used during generation and test files.

#### Scenario: ValidCandidatesFound
- **GIVEN** Files meeting complexity criteria
- **WHEN** selectCandidates is called
- **THEN** Candidates are selected and returned

#### Scenario: NoCandidatesFound
- **GIVEN** No files meeting complexity criteria
- **WHEN** verify is called
- **THEN** it throws `No suitable verification candidates found`

### Requirement: Getprediction

The system SHALL obtain one LLM prediction per candidate file (purpose, imports, exports, logic, related requirements) from the candidate's domain spec, falling back to the combined spec context when the domain has no spec.

#### Scenario: ValidPredictionsGenerated
- **GIVEN** a candidate file and its domain spec
- **WHEN** verifyFile runs for the candidate
- **THEN** the result carries the prediction's purpose, import, and export comparisons

#### Scenario: InvalidPredictionsGenerated
- **GIVEN** an LLM response that is not a JSON object
- **WHEN** the prediction is parsed
- **THEN** an error is thrown and verify records that file as failed instead of scoring it

### Requirement: Generatereport

The system SHALL generate a detailed verification report including domain breakdown, common gaps, and recommendations.

#### Scenario: ValidVerificationReportGenerated
- **GIVEN** Valid verification results
- **WHEN** verify completes
- **THEN** A verification report with domain breakdown, common gaps, and a recommendation is returned

### Requirement: DecisionVerificationDisclosesAbsentEvidence

When decision verification runs without a diff to check against (no git repository, or diff
building failed), the resulting decisions SHALL be marked with absent verification evidence
(a distinct status or an explicit `verificationEvidence: 'none'`), surfaced at the approval
gate/TUI — they SHALL NOT be labeled "verified" identically to diff-verified decisions.

A failure to start background consolidation SHALL be reported as not started, rather than
claiming verification is running. See the installation-only launch rule in `mcp-security`.

#### Scenario: A non-git consolidation does not claim verification

- **GIVEN** decision consolidation in a workspace that is not a git repository
- **WHEN** the decisions are produced
- **THEN** each is marked as having no verification evidence, distinguishable from a
  diff-verified decision at the approval surface

### Requirement: VerificationReportDisclosesItsDenominator

The verification report SHALL disclose how many candidates were attempted and how many failed
(with per-file failure reasons), and SHALL label aggregate figures (overall confidence, sampled
files) as computed over the successful subset. When failed candidates exceed a disclosed
fraction of the attempted sample, the report's recommendation SHALL be withheld or explicitly
qualified — a readiness verdict SHALL never be presented as if the full sample was checked when
most of it was not.

#### Scenario: Failures shrink the numerator, not the truth

- **GIVEN** 12 verification candidates of which 9 fail (e.g. rate-limited)
- **WHEN** the report is generated
- **THEN** it reports 12 attempted, 9 failed, 3 verified — not "Files Verified: 3" alone
- **AND** the recommendation is withheld or carries an explicit low-coverage qualification

#### Scenario: A clean run is unqualified

- **GIVEN** a run where every candidate verifies without error
- **WHEN** the report is generated
- **THEN** attempted equals verified, failed is zero, and the recommendation carries no
  coverage qualification

#### Scenario: The report timestamp is locale-independent

- **GIVEN** any generated verification report
- **WHEN** its timestamp is written
- **THEN** it is ISO 8601, matching sibling artifacts

### Requirement: RequirementClaimsRequireEvidence

The verifier SHALL NOT synthesize per-requirement implementation membership from a scalar score.
When coverage comes from an LLM-judged score, the report SHALL present that scalar with its
provenance and SHALL NOT name individual requirements as implemented or unimplemented. Named
requirement-level feedback SHALL be emitted only by a path that assessed each named requirement
against the file's content.

#### Scenario: The LLM-scored path names no requirements

- **GIVEN** a file whose requirement coverage comes from an LLM score
- **WHEN** its verification result is reported
- **THEN** the report and interactive output present the coverage score and its LLM provenance
- **AND** no feedback names individual requirements as implemented or unimplemented

#### Scenario: The evidence-bearing path may still name requirements

- **GIVEN** a file assessed by the deterministic keyword-matching fallback
- **WHEN** a requirement's keywords do not appear in the file
- **THEN** that requirement may be named in feedback, because it was individually assessed

### Requirement: LlmJudgedScoresCarryProvenance

Any verification metric derived from an LLM's self-reported judgment (such as
`specAccuracyScore`) SHALL be labeled with its provenance in verifier output — `llm-judged`
plus the judging model's id. A deterministic comparison that consumes an LLM prediction,
such as export matching, SHALL identify both the deterministic comparison and the prediction's
model. Fully deterministic checks SHALL remain separately attributed. The verifier SHALL NOT
blend these inputs into an undifferentiated score: any mixed composite SHALL publish its
evidence basis and weights. When no LLM judgment is available, a deterministic fallback
(keyword overlap) SHALL be labeled as such, so a reader can always tell measurement from
opinion.

#### Scenario: An LLM-judged score is labeled

- **GIVEN** a verification run where the LLM returned a `specAccuracyScore` for a file
- **WHEN** the verification report is rendered
- **THEN** the score carries a `llm-judged` provenance label with the model id, distinct from
  the deterministic sub-check results

#### Scenario: The fallback is not passed off as a judgment

- **GIVEN** a verification run where no LLM score is available for a file
- **WHEN** the keyword-overlap fallback supplies the similarity
- **THEN** the score is labeled as the deterministic fallback, and no LLM provenance is
  implied

#### Scenario: No blended number

- **GIVEN** a report containing both LLM-judged and deterministic results
- **WHEN** summary metrics are computed
- **THEN** each summary line attributes its inputs; no single figure silently mixes
  LLM-judged and deterministic components

#### Scenario: A deterministic comparison names its LLM operand

- **GIVEN** export matching deterministically compares source exports with an LLM-predicted
  export list
- **WHEN** the verification result or report is rendered
- **THEN** the metric is labeled as a deterministic comparison over an LLM prediction and
  carries the prediction model's id

### Requirement: RequirementDescriptionIsTheNormativeText

When verification recovers a requirement's description from a spec, it SHALL take the first line of
normative text after the `### Requirement:` heading, skipping provenance lines — an
`**Implementation**:` anchor item and the backtick-only lines directly continuing it, and provenance
blockquotes that open with a label and colon (`> Decision recorded:`, `> Date:`) or hold only a code
span. A line that merely mentions an anchor, a normative line that is only a code span, and a
blockquote carrying normative text SHALL remain the description.

#### Scenario: A provenance line is not the description

- **GIVEN** a requirement whose multi-line implementation anchor or decision blockquote precedes its
  `The system SHALL …` line
- **WHEN** verification parses the spec
- **THEN** the requirement's description is the `The system SHALL …` line

#### Scenario: A normative blockquote is still the description

- **GIVEN** a requirement whose only text is `> The system SHALL quote.`
- **WHEN** verification parses the spec
- **THEN** the requirement's description is that blockquote line

## Technical Notes

- **Implementation**: `src/core/verifier/verification-engine.ts`, `src/core/decisions/verifier.ts`, `src/api/decisions.ts`, `src/cli/commands/decisions.ts`, `src/cli/tui-approval.ts`, `src/core/services/mcp-handlers/decisions.ts`
- **Dependencies**: LLMService, DependencyGraphResult, DependencyNode, ImportExportParser

## Decisions

> Decision pointer: e8a8b597 — "Carry the analyzed project root into local CLI provider execution" is recorded in `openspec/specs/llm/spec.md`; it also affects this domain.
