# mcp-handlers spec delta

## ADDED Requirements

### Requirement: NotFoundNamesSkippedTrackedSource

When a symbol is not found, and its name appears in a git-tracked source file the walker skipped,
the answer SHALL name the file or folder and the skip reason, and the setting that includes it
when there is one. Every tool that can report a symbol as not found SHALL do this.

#### Scenario: A source file skipped as binary

- **GIVEN** a function declared only in a tracked source file that contains a NUL byte
- **WHEN** `analyze_impact` is called for it
- **THEN** the answer names the file and says it was skipped as binary

#### Scenario: A symbol in an excluded folder

- **GIVEN** a function declared only in a tracked folder that `excludePatterns` names
- **WHEN** `verify_claim` is called for it
- **THEN** the answer names the folder and `includePatterns`
