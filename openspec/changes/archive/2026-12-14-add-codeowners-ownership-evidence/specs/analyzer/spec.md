# analyzer spec delta

## ADDED Requirements

### Requirement: CodeownersResolutionIsDeclarativeAndDialectHonest

The system SHALL resolve declared file ownership from the repository's local CODEOWNERS file as a
pure function of the file path: GitHub-format patterns applied last-match-wins, with no git
history, no network call and no model. A repository with no CODEOWNERS file SHALL yield an explicit
"not assessed" result, and ownership SHALL never be inferred from authorship. A file in an
unsupported format SHALL yield an explicit unsupported-format result and no owner map. A single
rule that cannot be read with certainty SHALL be skipped and counted: it SHALL contribute no owner,
and a path whose result depends on it SHALL be reported as not assessed, never as unowned and never
as owned by an earlier rule. The file SHALL be read only inside the repository root, never through
a symbolic link, and only below the size at which GitHub stops loading it. Patterns SHALL be
matched in bounded work without a generated regular expression.

#### Scenario: The last matching rule wins

- **GIVEN** a CODEOWNERS with `* @org/core` followed by `src/api/ @org/api-team`
- **WHEN** ownership is resolved for `src/api/routes.ts`
- **THEN** the owner is `@org/api-team`, and no git state is read

#### Scenario: An unsupported format is reported, not guessed

- **GIVEN** a CODEOWNERS file that uses GitLab section syntax
- **WHEN** the resolver parses it
- **THEN** the result names the format as unsupported and serves no owner map

#### Scenario: A rule that is not read never yields a guessed owner

- **GIVEN** a CODEOWNERS with `* @org/core` followed by `!docs/ @org/docs`
- **WHEN** ownership is resolved for `src/a.ts`
- **THEN** the result is "not assessed" and names the rule's line, and the rule is counted as not read
