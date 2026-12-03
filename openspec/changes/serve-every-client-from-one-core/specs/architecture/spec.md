# architecture spec delta

## ADDED Requirements

### Requirement: EveryClientUsesOneCore

A check SHALL decide its own findings, actions and proof, and every surface SHALL use that one
implementation. A hook adapter SHALL only translate client events and replies, remove repeats, fit
the budget and choose what to hand back.

#### Scenario: One break, two surfaces

- **GIVEN** a diff that breaks a contract, and a check available through MCP and a hook
- **WHEN** both run on the same repository state
- **THEN** the finding code, action, proof and limits are equal

#### Scenario: A client with MCP only

- **GIVEN** an MCP client with no OpenLore hook adapter
- **WHEN** it calls an exposed OpenLore tool
- **THEN** it gets the same answer as any other client, and OpenLore does not claim automatic delivery

### Requirement: ClientSupportIsProvenPerMoment

Each client and hook moment SHALL be listed as `live`, `replayed` or `not supported` in one
generated table. `live` SHALL need a saved run, with the client version, showing the model
received the text. Documentation or replayed payloads alone SHALL NOT be called supported.

#### Scenario: Only a replay exists

- **GIVEN** a Codex before-stop hook that passes tests with documented payloads, and no real run
- **WHEN** the support table is generated
- **THEN** the moment is listed as `replayed`, not supported
