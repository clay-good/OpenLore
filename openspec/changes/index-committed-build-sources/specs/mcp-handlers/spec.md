# mcp-handlers spec delta

## ADDED Requirements

### Requirement: NotFoundNamesSkippedTrackedSource

When a symbol is not found, and its name appears in a git-tracked source file the walker skipped,
the answer SHALL name the file or folder and the skip reason, and the setting that includes it
when there is one. Every tool that reports a named symbol as absent from the code graph SHALL do
this. The skip reason SHALL name the layer that rejected the file, and a setting SHALL be offered
only where that setting would include it.

#### Scenario: A source file skipped as binary

- **GIVEN** a function declared only in a tracked source file that contains a NUL byte
- **WHEN** `analyze_impact` is called for it
- **THEN** the answer names the file and says it was skipped as binary

#### Scenario: A symbol in an excluded folder

- **GIVEN** a function declared only in a tracked folder that `excludePatterns` names
- **WHEN** `verify_claim` is called for it
- **THEN** the answer names the folder and `includePatterns`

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
