# cli spec delta

## ADDED Requirements

### Requirement: CodexPatchesAreCheckedBeforeTheEdit

For a Codex `apply_patch`, the before-edit hook SHALL run the pending-edit checks on the exact
content Codex would write, for each file. If any file in the patch cannot be applied exactly, the
hook SHALL make no pending-edit finding for that patch.

#### Scenario: A bad import in a patch

- **GIVEN** an `apply_patch` that imports a name its target does not export
- **WHEN** the before-edit hook runs
- **THEN** it names the missing export before the file changes

#### Scenario: A stale hunk

- **GIVEN** an `apply_patch` with two files, one of whose context lines do not match
- **WHEN** the before-edit hook runs
- **THEN** it makes no pending-edit finding for either file

### Requirement: DoctorSeparatesInstalledFromRunning

Each hook run record SHALL name its harness, and every exit path SHALL record a run. `openlore
doctor` SHALL report each client hook as installed, seen to run, or not seen, and SHALL say when a
client needs the user to review a hook. OpenLore SHALL NOT trust a hook for the user.

#### Scenario: A Codex hook that never ran

- **GIVEN** a Codex hook that is installed and has no recorded run
- **WHEN** `openlore doctor` runs
- **THEN** it says no run was seen and how to review the hook, and does not report the hook as working

#### Scenario: An upgrade changed the hook

- **GIVEN** an upgrade that rewrote the hook command Codex had trusted
- **WHEN** `openlore doctor` runs
- **THEN** it says Codex must review the hook again
