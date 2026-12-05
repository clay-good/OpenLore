# analyzer spec delta

## ADDED Requirements

### Requirement: CallsOutsideNamedFunctionsAreRecorded

The call graph SHALL record a resolved call that has no enclosing named function. Its caller SHALL
be the module caller of that file, with the real call line. The module caller SHALL have no span
and SHALL NOT change any existing node id. A language without this support SHALL disclose the gap
in the language-support registry.

#### Scenario: A module-level array

- **GIVEN** a file that calls a helper 40 times in a module-level array
- **WHEN** the graph is built
- **THEN** 40 call sites to the helper are recorded from that file's module caller, each with its line

#### Scenario: An anonymous command callback

- **GIVEN** a CLI file that calls `runUpdate()` inside `.action(async () => ...)`
- **WHEN** the graph is built
- **THEN** `runUpdate` has a caller in that file at the call line

#### Scenario: Node ids stay the same

- **GIVEN** two sibling functions with the same name at the top level of one file
- **WHEN** the graph is built
- **THEN** both keep the ids they had before this change

### Requirement: ModuleCodeIsLiveWhenItsFileIsLoaded

A module caller SHALL be live when its file is a test file, is invoked by a configuration, holds
a live function, or is imported by a live file. In a test file it SHALL be a test node. When OpenLore cannot show how its file is
loaded, a function that only it calls SHALL NOT be confirmed dead or safe to change.

#### Scenario: A helper used by an imported rules file

- **GIVEN** an imported file whose module-level array calls a helper
- **WHEN** dead code is computed
- **THEN** the helper is not reported dead

#### Scenario: A helper used by a script

- **GIVEN** a script run by a Makefile, which nothing imports, calls a helper at module level
- **WHEN** `verify_claim` checks `dead` on the helper
- **THEN** the verdict is `unverifiable`, not `confirmed`

### Requirement: ModuleCallersAreNotCodeUnits

A module caller SHALL count as a direct caller of what it calls. It SHALL NOT be a hub, god-
function, entry-point, dead-code, coverage-gap, clone, leaf or low-risk candidate, SHALL NOT be
ranked by search or `orient`, and SHALL NOT appear in symbol continuity or the public surface.

#### Scenario: A busy module

- **GIVEN** a file whose module level makes 200 calls
- **WHEN** hubs, god functions and dead-code candidates are computed
- **THEN** the module caller is in none of these lists, and each callee lists it as a direct caller

### Requirement: PythonPrivateFunctionsAreGraphNodes

The call graph and the signature extractor SHALL include Python functions and methods whose names
start with an underscore, including dunder methods, and the calls made inside them. A naming
convention SHALL NOT remove a function from the graph.

#### Scenario: A private function in the middle

- **GIVEN** `entry` calls `_private_caller`, which calls `public_target`
- **WHEN** the graph is built
- **THEN** all three are nodes and both calls are edges

#### Scenario: A dunder method

- **GIVEN** a class that defines `__call__`
- **WHEN** the graph is built
- **THEN** `__call__` is a node
