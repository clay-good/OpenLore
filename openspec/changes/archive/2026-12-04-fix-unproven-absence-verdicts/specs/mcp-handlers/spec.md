# mcp-handlers spec delta

## ADDED Requirements

### Requirement: AbsenceVerdictsNeedASecondSource

An answer that a symbol is unused, unreachable or safe to change SHALL require zero unexplained
uses of its name in the working tree, as defined in the change design. `dead` SHALL also keep its
reachability rule. Otherwise the answer SHALL be `unverifiable`, with the exact count and up to
three `file:line` examples. A search that fails, is capped or runs without git SHALL also give
`unverifiable`.

#### Scenario: A call in a module array

- **GIVEN** a function called 40 times from a module-level array, with no call edge
- **WHEN** `verify_claim` checks `dead` or `safe-to-change`
- **THEN** the verdict is `unverifiable`, the count is 40, and three call lines are named

#### Scenario: A caller the graph does not hold

- **GIVEN** a Python function called only by a `_private` function that has no node
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names the call line

#### Scenario: A destructured dynamic import

- **GIVEN** the only use is `const { factCacheDisabledByEnv } = await import(...)` and a call to that name
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable`

#### Scenario: An interface member

- **GIVEN** a method with no caller whose name matches a member of an interface it implements
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names the interface member

#### Scenario: A re-export

- **GIVEN** a function with no caller that an index file re-exports
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names the re-export line

#### Scenario: A file that text search hides

- **GIVEN** the only call is in a tracked source file that contains a NUL byte
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable`

#### Scenario: A caller added after the build

- **GIVEN** an untracked file created after the last index build that calls the function
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable` and names the new call line

#### Scenario: A chain of dead functions

- **GIVEN** `a` calls `b`, nothing reaches `a`, and neither name appears anywhere else
- **WHEN** `verify_claim` checks `dead` on `b`
- **THEN** the verdict is `confirmed`, as `find_dead_code` reports

#### Scenario: A truly unused function

- **GIVEN** a function whose name appears only in its declaration, its own body and a comment, and that is not a liveness root
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `confirmed`

### Requirement: ImplicitCallsAreNeverProofOfAbsence

`dead` and `safe-to-change` SHALL NOT be `confirmed` for a Python dunder method, a method that
overrides or implements a type outside the index, a TypeScript or JavaScript method of an object
literal or a function assigned to a property, or a function whose only callers are module code in a
file that OpenLore cannot show is loaded. The answer SHALL be `unverifiable` and name the
reason.

#### Scenario: A protocol method

- **GIVEN** a class that defines `__eq__`, whose name appears nowhere else
- **WHEN** `verify_claim` checks `dead`
- **THEN** the verdict is `unverifiable`

#### Scenario: A library override

- **GIVEN** a class that extends a library class and overrides `render`
- **WHEN** `verify_claim` checks `safe-to-change` on `render`
- **THEN** the verdict is `unverifiable` and names the base class

#### Scenario: A method of an object handed to a host

- **GIVEN** an object literal with a method `renderCall`, passed to a plugin host's `registerTool`, and no other line naming `renderCall`
- **WHEN** `verify_claim` checks `dead` or `safe-to-change` on `renderCall`
- **THEN** the verdict is `unverifiable` and says it is a method of an object literal

#### Scenario: A standalone script

- **GIVEN** a helper called only from module code in a script that nothing imports and no manifest or config names
- **WHEN** `verify_claim` checks `dead` on the helper
- **THEN** the verdict is `unverifiable`

### Requirement: LivenessRootsAreNeverSafeToChange

`verify_claim` SHALL NOT confirm `safe-to-change` for a symbol in the liveness root set that
`dead` uses, such as a declared or framework route handler, an RPC handler, a deployed symbol, an
entry point or a config-invoked function. It SHALL answer `unverifiable` and name the root.

#### Scenario: A live route handler

- **GIVEN** `createOrder` serves `POST /v1/orders` and has no code caller
- **WHEN** `verify_claim` checks `safe-to-change`
- **THEN** the verdict is `unverifiable` and names `POST /v1/orders`

#### Scenario: An entry point

- **GIVEN** a file that the package manifest's `bin` names, and a function in it
- **WHEN** `verify_claim` checks `safe-to-change` on that function
- **THEN** the verdict is `unverifiable` and names the manifest

### Requirement: ImpactAdviceFollowsTheSecondSource

When unexplained uses exist, `analyze_impact` and `blast_radius` SHALL set `complete` to `false`,
name the uses, and give no low-risk level or advice to change freely. The leaf and low-risk lists
SHALL NOT call such a symbol unreachable or safe to delete.

#### Scenario: Zero callers in the graph

- **GIVEN** a function with no resolved caller and five unexplained uses
- **WHEN** `analyze_impact` runs
- **THEN** `complete` is `false`, the five uses are counted, and the strategy does not say "refactor freely"

#### Scenario: The leaf list

- **GIVEN** the same function
- **WHEN** the leaf list is produced
- **THEN** it does not say the function is unreachable or safe to delete

### Requirement: ContractAndEndpointAbsenceIsNotAsserted

A contract finding and an `endpoint-consumed` claim SHALL say that no matched caller was found,
never that none exists. A source line that mentions the operation path SHALL be named as an
unmatched mention, matching segment by segment with `{param}` matching any segment. With such a
mention, `endpoint-consumed` SHALL be `unverifiable`.

#### Scenario: A client the extractor cannot read

- **GIVEN** a client posts to `/v1/orders` in a form the extractor cannot read, and the diff adds a required field
- **WHEN** the contract finding is produced
- **THEN** it names the client line as an unmatched mention and does not say there is no caller

#### Scenario: A parameter in the path

- **GIVEN** a client builds `` `/v1/orders/${id}` `` and the operation is `GET /v1/orders/{id}`
- **WHEN** `endpoint-consumed` is checked and no call edge exists
- **THEN** the verdict is `unverifiable` and names the client line
