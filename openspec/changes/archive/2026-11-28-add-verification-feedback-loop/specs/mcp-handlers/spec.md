# mcp-handlers spec delta

## ADDED Requirements

### Requirement: ChangeVerificationReceiptIsComposedAndActionable

The opt-in `verify_change` tool SHALL grade the working-tree diff against a base and return one
advisory receipt composed from existing checks: `blast_radius` (with tests to run and spec drift),
`structural_diff` (with check weakening), the generated-file guard, phantom references, and request
bodies. Each item SHALL name its subject, check, severity, and the fact behind it. Items SHALL be sorted by
severity and capped, with the omitted count stated.

#### Scenario: A change gets one ordered list

- **GIVEN** a diff that removes a called function, adds a call into a deprecated function, and
  touches code a requirement links to
- **WHEN** `verify_change` runs
- **THEN** the receipt lists the removed function first, the spec drift next, and the deprecated
  call last, each with its subject, check, severity, and the fact behind it, and it names the tests to run

#### Scenario: The receipt is capped, not a dump

- **GIVEN** a diff whose checks produce more items than the cap
- **WHEN** the receipt is built
- **THEN** it keeps the highest-severity items and states the number omitted

#### Scenario: A base that does not resolve is disclosed

- **GIVEN** a `baseRef` that git cannot resolve
- **WHEN** `verify_change` runs
- **THEN** the receipt is graded against the fallback base that `blast_radius` resolves, and a
  boundary names both the requested and the resolved base

#### Scenario: A failed check is a boundary, not a clean result

- **GIVEN** `structural_diff` fails for the diff
- **WHEN** `verify_change` runs
- **THEN** the receipt carries the other checks' items and a boundary that names the failure, and if
  `blast_radius` itself fails the tool returns an error instead of a receipt

#### Scenario: Policy classifies, the default is advisory

- **GIVEN** no `enforcement.policy` in the repository
- **WHEN** `verify_change` returns findings
- **THEN** `gated` is false and nothing blocks

#### Scenario: It grades, it does not author

- **WHEN** `verify_change` returns
- **THEN** it has run no tests and changed no file

### Requirement: VerificationReceiptCoversEveryDiffCheck

`verify_change` SHALL also report, each with proof: breaking exports with their consumers
(`certify_public_surface`), contract breaks and parity verdicts (`certify_service_contract`), env
keys the diff stops reading that an IaC site still sets, new architecture-rule violations,
`secret-added`, and `cycle-introduced`. Each `nextAction` SHALL state a fact, not an order, and the
receipt SHALL carry a `schemaVersion` field. A folded-in check that fails or passes its time limit
SHALL be a boundary and SHALL be named in `checksIncomplete`, never read as "no findings".

#### Scenario: Only a new violation is reported

- **GIVEN** the rule "core must not import cli", one violation at the base, and a diff that adds a
  second one
- **WHEN** `verify_change` runs
- **THEN** the receipt lists only the violation the diff added

#### Scenario: A pasted key is flagged without being repeated

- **GIVEN** a diff that adds a line with an API key that matches a credential pattern
- **WHEN** `verify_change` runs
- **THEN** a registered advisory `secret-added` finding names the file, line, and pattern class, and
  no output contains the key

#### Scenario: A narrowed export names its consumers

- **GIVEN** a diff that narrows a parameter type of an exported function another file calls
- **WHEN** `verify_change` runs
- **THEN** one item names the export, its rule code, and the consumer file, and it ranks above spec
  drift

#### Scenario: An env key still set is named with its line

- **GIVEN** a diff that stops reading an env var that a Dockerfile still sets
- **WHEN** `verify_change` runs
- **THEN** one item names the env var and the Dockerfile line

#### Scenario: Only a new import cycle is reported

- **GIVEN** a base where `a.ts` imports `b.ts`, and a diff that makes `b.ts` import `a.ts`
- **WHEN** `verify_change` runs
- **THEN** a registered advisory `cycle-introduced` finding names `a.ts` → `b.ts` → `a.ts`, and
  cycles present at the base are not reported

### Requirement: StagedDiffIsGradedOnlyWhenExact

`verify_change` SHALL accept an optional `staged` input. Because every composed check reads the
working tree, it SHALL grade the staged diff only when the working tree holds nothing beyond the
index, and SHALL otherwise fail naming the files that differ, returning no items.

#### Scenario: A staged-only change is graded

- **GIVEN** a change that is staged, and no unstaged or untracked file
- **WHEN** `verify_change` runs with `staged: true`
- **THEN** the receipt grades that change and is marked `staged: true`

#### Scenario: More than the index is refused

- **GIVEN** a staged change, plus an unstaged edit and an untracked file
- **WHEN** `verify_change` runs with `staged: true`
- **THEN** it fails naming both files, and returns no items
