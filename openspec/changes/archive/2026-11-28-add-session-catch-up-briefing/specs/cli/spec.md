# cli spec delta

## ADDED Requirements

### Requirement: SessionStartsWithACatchUpWhenSomethingNotableChanged

Once per harness session, `orient --inject` SHALL print at most 6 lines on what changed since the
previous session in the repository: on the first prompt, or, when its worker has not finished
within 1.5 s, on the first later prompt of the same session after it has. The base SHALL be the
HEAD at the previous session's last record write, kept after older records are pruned.

#### Scenario: A hub changed since the last session

- **GIVEN** a previous session whose last hook ran at commit A, and a merged commit after A that
  changes the body of a function classified `hub-change`
- **WHEN** the catch-up of a new session is printed
- **THEN** the output names commit A, the commit count, and the hub's name and file

#### Scenario: The worker is not done in time

- **GIVEN** a catch-up whose worker runs longer than 1.5 s
- **WHEN** the first prompt of a new session is submitted
- **THEN** that prompt's other output is printed within the moment's limit, and the next prompt
  after the worker finished prints the catch-up once

### Requirement: CatchUpNamesOnlyProvenNotableFacts

The catch-up SHALL name only changed symbols in the `surprising-change`, `hub-change`, or
`chokepoint-change` tiers that the symbol changed-set proved changed or added, decisions recorded or
rejected after the decision ledger's size at the base write, remembered facts anchored in a changed
file that now read drifted or orphaned, and, beside one of those, live peers of other worktrees read when
it is printed. Symbols and memories SHALL be assessed only against an index that holds HEAD: built at HEAD, its
content fingerprint matching the working tree, and no source path in the working tree differing from
HEAD; otherwise the symbols SHALL be stated as not assessed, with the reason. Its fact lines SHALL be framed as
untrusted data with their provenance.

#### Scenario: Only the module level of a hub's file changed

- **GIVEN** commits after the base that change only module-level code in a hub's file
- **WHEN** the catch-up of a new session is computed
- **THEN** the hub is not named

#### Scenario: The index predates HEAD

- **GIVEN** commits after the base, and an index built before them
- **WHEN** the catch-up of a new session is computed
- **THEN** one line says the changed symbols are not assessed and why, and no symbol is named

### Requirement: CatchUpIsQuietOrSaysNotAssessed

The catch-up SHALL print nothing when it has no notable fact or no previous session. When the base
is not an ancestor of HEAD, or is not in the clone, it SHALL print one "not assessed" line with the
reason and no symbols.

#### Scenario: Only ordinary changes

- **GIVEN** commits after the base that change only `ordinary-change` symbols, and no decision,
  memory, or peer change
- **WHEN** the first prompt of a new session is submitted
- **THEN** no catch-up is printed

#### Scenario: A later prompt is quiet

- **WHEN** a prompt is submitted in a session that was already given its catch-up
- **THEN** no catch-up is printed

#### Scenario: The base is gone

- **GIVEN** a previous session's head that is not an ancestor of HEAD
- **WHEN** the first prompt of a new session is submitted
- **THEN** one line says the catch-up is not assessed and why, and no symbol is listed

#### Scenario: First session in a repository

- **GIVEN** no other session record in the repository
- **WHEN** the first prompt is submitted
- **THEN** no catch-up is printed
