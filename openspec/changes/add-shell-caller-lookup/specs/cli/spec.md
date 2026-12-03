# cli spec delta

## ADDED Requirements

### Requirement: SearchListsCallersInShellForm

`openlore search --callers <symbol>` SHALL print one `file:line` and caller per call site, then
one coverage line. It SHALL exit 0 for a complete list with callers, 4 for a complete answer with
none, 5 for an incomplete answer or an ambiguous name, and 1 for an error.

#### Scenario: Callers are found

- **GIVEN** a function with three resolved call sites and no unexplained use
- **WHEN** `openlore search --callers` runs for it
- **THEN** it prints three call lines and a complete coverage line, and exits 0

#### Scenario: Uses are unexplained

- **GIVEN** a function with no resolved caller and one unexplained use
- **WHEN** `openlore search --callers` runs for it
- **THEN** it prints the unexplained line, says the answer is incomplete, and exits 5

#### Scenario: An ambiguous name

- **GIVEN** a name that three functions share
- **WHEN** `openlore search --callers` runs without a file
- **THEN** it lists the three candidates and exits 5
