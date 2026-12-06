# analyzer spec delta

## ADDED Requirements

### Requirement: TrackedSourceOverridesAmbiguousFolderNames

The walker SHALL enter a folder named `build`, `out`, `target`, `bin`, `obj`, `android` or `ios`
when git tracks source files in it, and SHALL index only those tracked files, even when
`.gitignore` matches them. The repository's `.gitignore` is the ONLY layer this lifts: configured
exclusions, `.openlore-ignore`, the generated-file rules and the file cap SHALL still apply.

A tracked file counts as source when the walk would index it anywhere, not when a call-graph
parser knows its language.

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

### Requirement: OnlyAGeneratorsOwnSignalKeepsAFileOut

A tracked file SHALL be kept out of a build-named folder's admitted set only on a signal the
generator itself wrote: a source map committed beside it, or a minified name.

A folder-level declaration SHALL NOT be read, and a file SHALL NOT be judged by whether its name
resembles another file's. A file kept out this way SHALL be nameable as skipped tracked source,
because a signal with no safety net hides a committed file. Committed output carrying no generator
signal SHALL be indexed.

#### Scenario: The reason names the real cause
- **GIVEN** a tracked `out/bundle.js` beside a committed `out/bundle.js.map`, and a hand-written
  `out/tool.ts` that opens the folder
- **WHEN** a tool names it as skipped tracked source
- **THEN** the reason says a generator signed it, not that a rule matched its name

#### Scenario: A file a generator signal keeps out
- **GIVEN** git tracks a hand-written `target/levels.ts` beside a hand-written `target/levels.ts.map`
- **WHEN** a tool reports a symbol declared only in `target/levels.ts` as absent
- **THEN** the answer names `target/levels.ts`, rather than reading as "no such symbol"

#### Scenario: A generator's own signal
- **GIVEN** git tracks `out/shim.js`, `out/bundle.js`, `out/bundle.js.map` and `out/vendor.min.js`
- **WHEN** the repository is analyzed
- **THEN** `out/shim.js` is indexed, and `out/bundle.js` and `out/vendor.min.js` are not

#### Scenario: A bare basename collision
- **GIVEN** git tracks a hand-written `bin/cli.js` and an unrelated `src/cli.ts`
- **WHEN** the repository is analyzed
- **THEN** `bin/cli.js` is indexed

#### Scenario: Hand-written source beside a compiled copy
- **GIVEN** git tracks `src/httpGet.ts`, `build/httpGet.js` and a hand-written `build/deploy.ts`
- **WHEN** the repository is analyzed
- **THEN** `build/deploy.ts` is indexed, whatever the project declares as its output folder

#### Scenario: A hand-written declaration file
- **GIVEN** git tracks `out/ambient.d.ts` and no `out/ambient.ts` or `src/ambient.ts`
- **WHEN** a tool reports a symbol declared only there as absent
- **THEN** the answer names `out/ambient.d.ts`

### Requirement: AnOpenedFolderHasAReceipt

A walk that opened a build-named folder SHALL state each folder git opened and how many files
came from it, naming the deepest such folder each file sits under and counting only files that
folder admitted. A walk that opened none SHALL state nothing. The statement SHALL be persisted in the walk's
own record, and every surface of a briefing a caller asked for SHALL carry it. A moment the agent
did not ask for SHALL NOT: it is provenance, not a finding, and it is not new each time.

#### Scenario: The admit direction has a receipt
- **GIVEN** git tracks two source files under `pkg/build`
- **WHEN** the repository is analyzed
- **THEN** the walk reports `pkg/build/` with two files admitted, and the analyze output says so

#### Scenario: More folders than the statement lists
- **GIVEN** more opened folders than one statement carries
- **WHEN** a briefing carries the statement
- **THEN** it says how many it did not list

#### Scenario: A briefing names them
- **GIVEN** an analyzed repository in which git opened `pkg/build/`
- **WHEN** `orient` answers a task, as JSON or on the terminal
- **THEN** both name that folder and its count, read from the record the walk wrote

#### Scenario: Two build-named folders, one nested
- **GIVEN** git tracks a hand-written `android/app/src/main/java/Main.java` and a generated
  `android/build/generated/R.java`
- **WHEN** the repository is analyzed
- **THEN** the receipt names `android/build/` as well as `android/`, each with its own count

#### Scenario: A folder git did not open
- **GIVEN** nothing tracked under `build/`, and `build/forced.ts` indexed by `includePatterns`
- **WHEN** the repository is analyzed
- **THEN** the walk reports no admitted folders

### Requirement: TheWatcherAndTheWalkAgreeOnABuildNamedFolder

The watcher SHALL watch a file under a build-named folder only where the walk would index it.

#### Scenario: The watcher
- **GIVEN** a tracked file under `pkg/build` changes
- **WHEN** the watcher runs
- **THEN** the file is re-indexed, and untracked files in that folder are not watched

#### Scenario: An untracked file under any of those names
- **GIVEN** an untracked `out/bundle.ts` is written while the watcher runs
- **WHEN** the watcher decides whether to watch it
- **THEN** it is not watched, because the walk would prune it

### Requirement: OneSkipRuleAndOneGitFileList

Every skip list SHALL be composed from one shared rule, and each scan's set SHALL remain its own.
A packaged or linked build artifact SHALL neither open a folder nor count as source. The walk and
the watcher SHALL read one git file list the same way, so the index and the live lane cannot
disagree about one file.

#### Scenario: A glob exclusion over an opened folder

- **GIVEN** git tracks `pkg/build/http.ts` and the operator set `excludePatterns: ["**/build"]`
- **WHEN** the repository is analyzed
- **THEN** the folder is not walked, and the answer names `pkg/build/http.ts` and `includePatterns`

### Requirement: AnIncompleteGitFileListIsDisclosed

A file list git gave only in part SHALL be used and SHALL be disclosed as partial, whatever
folders the walk met. A submodule whose subtree is on disk and absent from the list SHALL make the
list partial. A walk with NO list SHALL say so only where a folder it could have overruled was
pruned.

#### Scenario: git's file list is incomplete

- **GIVEN** a git that rejects `--recurse-submodules`, or a filename that fails the UTF-8 decode
- **WHEN** the repository is analyzed
- **THEN** the names git did give are used, and the walk reports the list as partial

### Requirement: GitPresenceIsDecidedFromDisk

Whether a repository is present SHALL be decided from what is on disk, never from git's message
text, which is translated and which a work tree with a pruned gitdir shares with a directory that
holds no repository at all.

#### Scenario: A work tree whose gitdir is gone
- **GIVEN** a linked worktree holding committed source whose gitdir has been pruned, for which
  git says `not a git repository`
- **WHEN** the repository is analyzed
- **THEN** the walk reports the list as unreadable, not that there is no repository
