# mcp-handlers spec delta

## ADDED Requirements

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
