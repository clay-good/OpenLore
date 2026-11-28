# cli spec delta

## ADDED Requirements

### Requirement: PushedEvidenceYieldIsMeasuredLocally

Each printed line of a kind in the closed list (`PUSHED_KINDS`; the prompt briefing's function and
file lines, the edit facts, the stop receipt's findings, the handoff's touched and test lines)
that names a file, a symbol, or a test path SHALL be recorded in the per-session record, once
printed, with its moment, its kind, and what it names, never its text. A line that names nothing
SHALL NOT be recorded. The records SHALL NOT be sent anywhere.

#### Scenario: No text is stored

- **WHEN** a pushed line is recorded
- **THEN** the record holds its moment, kind, and references, and none of its words

#### Scenario: A line cut by the budget is not recorded

- **GIVEN** a prompt briefing whose token budget keeps the first function line and drops the second
- **WHEN** the briefing is printed
- **THEN** only the first line is recorded

### Requirement: PushedLineUseIsMatchedExactly

A line SHALL be marked used the first time, later in the same session, the agent edits (or, where
a moment observes reads, reads) a named file, runs a shell command whose text names a named test
path as a whole path, or `orient` or `recall` in the same worktree serves a named symbol after the
line was pushed. The edit a before-edit line was pushed before SHALL NOT mark it used.

#### Scenario: A followed line counts as used

- **GIVEN** a prompt briefing that named function `computeTotal` in `src/util.ts`
- **WHEN** the agent later edits `src/util.ts` in the same session
- **THEN** that line is recorded as used, and a line naming only another file is not

#### Scenario: A test command follows a line that names the test

- **GIVEN** a pushed line that names test path `src/util.test.ts`
- **WHEN** the agent runs `npx vitest run src/util.test.ts`
- **THEN** that line is recorded as used, and commands naming `src/util.test.tsx` or `vendor/src/util.test.ts` do not use it

#### Scenario: The warned edit itself is not use

- **GIVEN** a before-edit line about the pending edit of `src/main.ts`
- **WHEN** that edit lands and the after-edit moment sees it
- **THEN** the line is not used; a later edit of `src/main.ts` marks it used

### Requirement: StatusReportsEvidenceYield

`openlore status` SHALL report, per moment and kind over the last 7 days, the lines pushed, the
lines used, and the share used, and SHALL name each kind pushed 20 times or more with no use as a
candidate to cut or fix. Nothing SHALL be turned off automatically. The agent's hook output SHALL
NOT change.

#### Scenario: An ignored kind is named

- **GIVEN** 25 pushed `handoff-touched` lines in the last 7 days and none used
- **WHEN** `openlore status` runs
- **THEN** it names `handoff-touched` as a candidate to cut or fix, and a kind with one use is not named

#### Scenario: No records

- **GIVEN** a repository where no hook printed a line
- **WHEN** `openlore status` runs
- **THEN** it prints no yield line and exits 0
