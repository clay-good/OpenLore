# mcp-handlers spec delta

## ADDED Requirements

### Requirement: NotFoundNamesSkippedTrackedSource

When a symbol is not found, and its name appears in a git-tracked source file the walker skipped,
the answer SHALL name the file or folder and the skip reason, and the setting that includes it
when there is one. Every tool that reports a named symbol as absent from the code graph SHALL do
this. The skip reason SHALL name the layer that rejected the file, and a setting SHALL be offered
only where that setting would include it.

An answer about one file the tool already read is not such an answer: it names that file and its
own cause. A record whose reason is not one the answer can explain SHALL be dropped rather than
restated.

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
