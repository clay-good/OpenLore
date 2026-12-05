# cli spec delta

## ADDED Requirements

### Requirement: SignatureBreaksAreHandedBackOnlyWhenOpen

An export or signature finding SHALL be handed back with `fix` when a known use is incompatible,
else with `raise` when the symbol is published or a declared contract, else with `decide` when a
use cannot be checked. When every known use fits and none is unexplained or unchecked, it SHALL
stay on the user line.

#### Scenario: Every caller is already updated

- **GIVEN** a private application where a required parameter is added and every known caller passes it
- **WHEN** the agent stops
- **THEN** the finding stays on the user line and is not handed back

#### Scenario: A caller cannot be checked

- **GIVEN** a signature change whose only caller passes spread arguments
- **WHEN** the agent stops
- **THEN** the finding is handed back with `decide` and names that caller

#### Scenario: A parameter type changed

- **GIVEN** a parameter changes from `string` to `number` and every caller passes the same number of arguments
- **WHEN** the agent stops
- **THEN** the finding is handed back with `decide`

#### Scenario: A caller still uses the old shape

- **GIVEN** a required parameter is added and one caller still passes the old arguments
- **WHEN** the agent stops
- **THEN** the finding is handed back with `fix` and names that caller

### Requirement: PublishedSymbolsFollowTheirManifest

A symbol SHALL count as published when its nearest manifest marks a published package: npm without
`"private": true`, Python with a `[project]` table or `setup.py`, Rust without `publish = false`,
or any Go module. When this cannot be decided, it SHALL count as published.

#### Scenario: A private application

- **GIVEN** `package.json` has `"private": true`
- **WHEN** an export changes
- **THEN** it is not treated as published

#### Scenario: A monorepo package

- **GIVEN** a package folder whose own `package.json` has no `private` field, inside a private workspace root
- **WHEN** an export in that package changes
- **THEN** it is treated as published

#### Scenario: An undecidable package

- **GIVEN** a folder with no manifest that OpenLore can read
- **WHEN** an export changes
- **THEN** it is treated as published

### Requirement: StopIsSilentWhenNothingChanged

When this session changed nothing (by the session-start content record) and no item is open, the
before-stop hook SHALL print nothing, SHALL exit before it loads the graph, and SHALL still record
the run. On the latency-test fixture, its p95 SHALL be at most 1.5 seconds in that case and at
most 5 seconds for a one-file edit, before the CI multiplier.

#### Scenario: A read-only turn

- **GIVEN** a session that answered a question and changed no file
- **WHEN** the agent stops
- **THEN** the hook prints nothing, does not open the index, and the run is recorded

#### Scenario: A tree that was dirty before the session

- **GIVEN** a file changed before the session started and not edited in it, holding a finding about its own content
- **WHEN** the agent stops
- **THEN** that file is not reported as the agent's change

#### Scenario: A finding in a file the session did not open

- **GIVEN** the session deletes a module, and the finding names a file that imports it, which the session never edited
- **WHEN** the agent stops
- **THEN** the finding is reported: a file dirty before the session and unchanged since is withheld only for the checks whose finding is caused by that file's own content

#### Scenario: A shell edit

- **GIVEN** a session that changed a file only outside the harness's edit tools, with a shell command
- **WHEN** the agent stops
- **THEN** the change is checked as the session's own

#### Scenario: The stop is the session's first hook

- **GIVEN** a session whose first hook is the stop itself, so no record of the tree was taken before its changes
- **WHEN** the agent stops
- **THEN** no record is taken, what the session changed stays not known for the whole session, and every stop reports everything it computes

### Requirement: StopUserLineHasOnlyFacts

The user line at stop SHALL NOT print a notice that states no finding about the change. Such
notices SHALL appear in `openlore status`. An incomplete check SHALL be named at stop only when
the change contains a file it covers.

#### Scenario: No shell command was seen

- **GIVEN** a session with a harmless edit and no shell command
- **WHEN** the agent stops
- **THEN** nothing about test runs is printed, and `openlore status` shows that runs were not observed

## MODIFIED Requirements

### Requirement: StopHandsBackNewFindingsOnce

At before-stop, new exact findings from the `verify_change` receipt (a registered finding code, or
an env key still set in infrastructure) that are still open SHALL be handed back once as the
harness's `block` decision, with proof and one action. It SHALL NOT block when `stop_hook_active`
is true or without a session record. Weights and heuristics (the risk summary, spec drift) stay
the user's line.

#### Scenario: A new break is handed back

- **GIVEN** a session diff that removes an export a function in another file still calls
- **WHEN** the agent stops for the first time
- **THEN** the hook returns `decision: "block"` with the item, the file that proves it, the consumers that still use the export, and its action

#### Scenario: No loop

- **GIVEN** the payload has `stop_hook_active: true`
- **WHEN** the hook runs
- **THEN** it does not block

#### Scenario: stop_hook_active is missing

- **GIVEN** a Codex payload without `stop_hook_active`, right after a stop that blocked
- **WHEN** the hook runs
- **THEN** it does not block again

#### Scenario: Nothing new

- **GIVEN** every open item was handed back earlier in the session
- **WHEN** the agent stops again
- **THEN** nothing is handed back to the agent

#### Scenario: A finding keeps its identity

- **GIVEN** an item handed back earlier, whose lines moved, or whose break was edited without being fixed
- **WHEN** the agent stops again
- **THEN** it is not handed back again

#### Scenario: No session record

- **GIVEN** a payload whose session record cannot be read or written
- **WHEN** the agent stops
- **THEN** nothing is handed back

#### Scenario: An item that needs a human

- **GIVEN** an open item that breaks a service contract (`contract-breaking`) or a published export, whose consumers may be outside the repository, or that adds a credential (`secret-added`)
- **WHEN** it is handed back
- **THEN** its action is to raise it to a human in the final message or pull-request body
