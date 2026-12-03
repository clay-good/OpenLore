# mcp-handlers spec delta

## ADDED Requirements

### Requirement: ReturnTypeChangesAreClassifiedByPosition

A wider return type SHALL be breaking. A narrower return type SHALL NOT be breaking for a function
or class method, and SHALL be breaking for a member of an interface or abstract class. `unknown`
and `any` SHALL count as the widest types.

#### Scenario: A wider return type

- **GIVEN** an exported function changes from `string` to `string | null`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

#### Scenario: A narrower return type

- **GIVEN** an exported function changes from `Promise<unknown>` to `Promise<{ total: number }>`
- **WHEN** its signature change is classified
- **THEN** it is non-breaking

#### Scenario: An interface member narrows

- **GIVEN** an exported interface method changes from `string | number` to `string`
- **WHEN** its signature change is classified
- **THEN** it is breaking

#### Scenario: An interface member widens

- **GIVEN** an exported interface method changes from `string` to `string | null`
- **WHEN** its signature change is classified
- **THEN** it is breaking, with code `return-type-widened`

### Requirement: TestBriefingsCoverOnlyCode

The line that says no test asserts on a file's symbols SHALL count only code symbols. A file that
holds only contract or infrastructure declarations SHALL NOT produce the line.

#### Scenario: An API specification

- **GIVEN** an agent is about to edit `openapi.yaml`
- **WHEN** the before-edit hook runs
- **THEN** it prints no line about tests that assert on its symbols
