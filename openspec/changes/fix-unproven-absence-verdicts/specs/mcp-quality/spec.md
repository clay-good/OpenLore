# mcp-quality spec delta

## MODIFIED Requirements

### Requirement: NoFalseCompleteness

The system SHALL NOT present a conclusion as complete when it crossed a known boundary: a
synthesized edge, reflection, an unindexed repository, or a stale index. An answer that rests on
absence SHALL also be incomplete when a second source shows unexplained uses. A boundary-crossing
or bounded answer SHALL always be distinguishable from a complete one by `complete`.

> Decision recorded: 08e71184
> Date: 2026-06-18

#### Scenario: Incomplete is never dressed as complete

- **GIVEN** a conclusion whose computation crossed a known blind spot or ran against a stale index
- **WHEN** the response is produced
- **THEN** its `confidenceBoundary.complete` is `false` and the crossing (or staleness marker) is named

#### Scenario: Zero callers with unexplained uses

- **GIVEN** `analyze_impact` finds zero callers, and the name has unexplained uses in source
- **WHEN** the response is produced
- **THEN** `complete` is `false`, the uses are named, and no advice says the symbol is free or low risk to change
