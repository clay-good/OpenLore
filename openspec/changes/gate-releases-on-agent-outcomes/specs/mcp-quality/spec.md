# mcp-quality spec delta

## ADDED Requirements

### Requirement: AccuracyIsCheckedAgainstAnIndependentSource

CI SHALL compare caller answers with a source that does not use OpenLore's graph, on pinned inputs
with a fixed seed, and SHALL replay a fixed set of breaking and harmless edits. It SHALL fail on a
false absence verdict, a missed required break, or recall below the committed baseline, and SHALL
need no model or network service.

#### Scenario: A caller is lost

- **GIVEN** a change that makes a module-level call disappear and its callee `confirmed` dead
- **WHEN** CI runs
- **THEN** the accuracy check fails and names the call line

#### Scenario: The baseline is lowered

- **GIVEN** a pull request that lowers the committed recall baseline without the owner's approval
- **WHEN** CI runs
- **THEN** the check fails

### Requirement: AgentResultsSeparateFixesFromWarnings

Agent runs SHALL report fixes, true warnings, repeated false statements and extra turns
separately. A fix SHALL need a held-out test to pass with the call still present. Tasks, rules and
run counts SHALL be committed before the first run. A person's correction SHALL be shown beside
the first score.

#### Scenario: A warning with a false fact

- **GIVEN** a run that says a change is breaking, says no caller exists, and leaves a real caller broken
- **WHEN** it is scored
- **THEN** it has no fix and one repeated false statement

#### Scenario: The call is deleted

- **GIVEN** a run that makes the held-out test pass by deleting the client call
- **WHEN** it is scored
- **THEN** it has no fix

### Requirement: AgentBaselinesAreIsolated

An agent run without OpenLore SHALL have no OpenLore hook, tool, plugin, skill, guidance or
command. The harness SHALL check the session's init and hook events before it reports results, and
SHALL stop when any of them is present.

#### Scenario: A project hook reaches the baseline

- **GIVEN** a clone whose `.claude/settings.json` still has an OpenLore hook
- **WHEN** the harness checks the baseline
- **THEN** it stops and names the hook

#### Scenario: The command is on the path

- **GIVEN** `openlore` is on `PATH` in the baseline
- **WHEN** the harness checks the baseline
- **THEN** it stops and names the command

### Requirement: ValueClaimsNameWhatWasTested

A claim that OpenLore improves agent results SHALL pass the committed release rule, and SHALL name
the client, models, repositories and number of runs. A client that was not run SHALL be listed as
not tested.

#### Scenario: Only Claude Code was run

- **GIVEN** results from Claude Code only
- **WHEN** the release notes are written
- **THEN** Codex is listed as not tested, and nothing is claimed for other MCP clients
