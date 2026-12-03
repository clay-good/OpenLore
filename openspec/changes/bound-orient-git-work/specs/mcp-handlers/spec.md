# mcp-handlers spec delta

## ADDED Requirements

### Requirement: ProvenanceChecksAreBatched

One request SHALL resolve its base once, then classify the provenance of all its files and
directories with at most two git processes, whatever the number of paths. Labels SHALL equal the
single-file result. A path that cannot be classified SHALL be `local-unreviewed`.

#### Scenario: Many decision files

- **GIVEN** a repository with 200 decision files
- **WHEN** `orient` runs
- **THEN** base resolution runs once, provenance then uses at most two git processes, and each file has the same label as before

#### Scenario: The batch fails

- **GIVEN** git cannot read the base
- **WHEN** provenance is classified
- **THEN** each affected path is `local-unreviewed`
