# analyzer spec delta

## ADDED Requirements

### Requirement: TrackedSourceOverridesAmbiguousFolderNames

The walker SHALL enter a folder named `build`, `out`, `target`, `bin`, `obj`, `android` or `ios`
when git tracks source files in it, and SHALL index only those tracked files, even when
`.gitignore` matches them. The repository's `.gitignore` is the ONLY layer this lifts: configured
exclusions, `.openlore-ignore`, the generated-file rules and the file cap SHALL still apply.

A tracked file counts as source when the walk would index it anywhere, not when a call-graph
parser knows its language. Every skip list SHALL be composed from this one rule; each scan's set
SHALL remain its own, and a scan with no git file list SHALL keep deciding by name.

#### Scenario: Tracked source in a build folder

- **GIVEN** git tracks `pkg/build/http.ts`, and `pkg/build/out.js` is untracked
- **WHEN** the repository is analyzed
- **THEN** `pkg/build/http.ts` is indexed and `pkg/build/out.js` is not

#### Scenario: The user excluded the folder

- **GIVEN** the same repository with `excludePatterns: ["pkg/build/**"]`
- **WHEN** the repository is analyzed
- **THEN** no file under `pkg/build` is indexed

#### Scenario: A generated file the author force-added

- **GIVEN** git tracks `build/app.min.js` and `build/real.ts`, both matched by `.gitignore`
- **WHEN** the repository is analyzed
- **THEN** `build/real.ts` is indexed and `build/app.min.js` is not

#### Scenario: The watcher

- **GIVEN** a tracked file under `pkg/build` changes
- **WHEN** the watcher runs
- **THEN** the file is re-indexed, and untracked files in that folder are not watched
