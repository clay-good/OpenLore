# mcp-security spec delta

## MODIFIED Requirements

### Requirement: ServedContentIsUntrustedAndCarriesItsProvenance

The requirement is unchanged. One scenario is added, because the provenance check's own path
argument was a way to defeat it: a pathspec that excludes the very path it asks about made git
look everywhere else, find that clean, and answer `reviewed-corpus` for a corpus with local edits.

#### Scenario: A path shape that would exclude the path it asks about

- **GIVEN** a provenance check whose path is absolute, climbs out of the analyzed root, or carries
  pathspec magic such as `:(exclude)`
- **WHEN** the check runs
- **THEN** the path is `local-unreviewed`, and the shape can never make unreviewed bytes carry the
  reviewed corpus's authority
