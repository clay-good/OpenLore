# mcp-quality spec delta

## ADDED Requirements

### Requirement: ServerInstructionsAreAccurateAndGated

MCP server instructions SHALL name only tools the server exposes, and SHALL keep their first 512
characters understandable alone. Text that tells an agent when to call a tool SHALL ship only
after it passes a rule written before its test, with the result saved.

#### Scenario: The default preset

- **GIVEN** a server that does not expose `verify_change`
- **WHEN** a client reads the instructions
- **THEN** they do not name `verify_change`

#### Scenario: Untested routing text

- **GIVEN** routing text with no saved passing result
- **WHEN** a release is prepared
- **THEN** the text is not shipped
