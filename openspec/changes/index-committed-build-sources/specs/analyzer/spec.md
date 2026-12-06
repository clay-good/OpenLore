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

### Requirement: CompiledOutputIsNotCommittedSource

A tracked file SHALL NOT count as source when it is compiled output, and SHALL be neither indexed
nor disclosed as skipped source. Compiled output is a file under a folder the project's own
`tsconfig`/`jsconfig` declares as `outDir`, `declarationDir` or `outFile`; a declaration file; or
a file with a committed source map beside it.

A walk that opened such a folder SHALL state which folders it opened and how many files came from
them, and a walk that opened none SHALL state nothing.

#### Scenario: Committed compiled output
- **GIVEN** `tsconfig.json` sets `outDir: "./build"`, and git tracks `src/httpGet.ts`,
  `build/httpGet.js` and `build/httpGet.d.ts`
- **WHEN** the repository is analyzed
- **THEN** only `src/httpGet.ts` is indexed, and nothing is disclosed as skipped source

#### Scenario: A committed bundle with a committed source map
- **GIVEN** git tracks `out/bundle.js`, `out/bundle.js.map` and a hand-written `out/shim.js`
- **WHEN** the repository is analyzed
- **THEN** `out/shim.js` is indexed and `out/bundle.js` is not

#### Scenario: The admit direction has a receipt
- **GIVEN** git tracks two source files under `pkg/build`
- **WHEN** the repository is analyzed
- **THEN** the walk reports `pkg/build/` with two files admitted, and the analyze output says so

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
