# analyzer spec delta

## ADDED Requirements

### Requirement: ExtractionFactEarlyCutoff

The incremental update SHALL compute a deterministic digest of each changed file's extracted
facts, without byte positions, and SHALL stop propagation when the file is eligible and its digest
equals the stored digest: only that file's positions move, no relation is rewritten, no dependent
file is parsed again, and no file is marked stale. Digests of different versions SHALL NOT be
compared. Otherwise the resulting graph SHALL NOT change.

#### Scenario: A comment-only edit parses no caller

- **WHEN** an indexed file with callers in other files is edited to change only comments and formatting
- **THEN** no caller file is parsed, and no file is marked stale
- **AND** the graph equals the graph `analyze --force` produces

#### Scenario: The file's own positions stay exact

- **WHEN** a cut-off edit inserts a comment block at the top of a file
- **THEN** each symbol's stored line range matches the current source

#### Scenario: A structural change propagates as today

- **WHEN** an edit changes a signature, or adds or removes a symbol, call, or import
- **THEN** the digests differ and the existing closure, work budget, and stale marks apply unchanged

#### Scenario: A version change never compares old digests

- **WHEN** the analyzer runs with a digest version that differs from the stored one
- **THEN** every stored digest is discarded and no file cuts off on it

### Requirement: EarlyCutoffEligibility

A changed file SHALL be eligible for the early cutoff only when no route is read from it, it is
not in the stale region, it has no synthesized relation other than CHA dispatch, no HTTP,
contract, or cross-file inheritance relation, and no other member of the same batch relies on it
to rebuild a caller or a consumer.

#### Scenario: A route file never cuts off

- **WHEN** a file the route readers find a route in is edited to change only comments or layout
- **THEN** the existing path runs, and the graph equals the graph `analyze --force` produces

#### Scenario: A batch member another member relies on takes the full path

- **WHEN** one batch adds a symbol in one file and edits only comments in a later file that calls it
- **THEN** the later file is re-resolved, and the graph equals the graph `analyze --force` produces
