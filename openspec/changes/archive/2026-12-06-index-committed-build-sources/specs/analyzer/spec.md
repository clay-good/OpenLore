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
- **THEN** the folder is not walked, and the answer names `pkg/build/http.ts` and the
  `--include` flag

### Requirement: AnIncompleteGitFileListIsDisclosed

A file list git gave only in part SHALL be used and SHALL be disclosed as partial, whatever
folders the walk met. A submodule whose subtree is on disk and absent from the list SHALL make the
list partial. A walk with NO list SHALL say so too, whatever folders it met: every name is then
missing, so no file can be named as skipped tracked source. A directory holding no repository at
all SHALL stay silent.

#### Scenario: No list at all, and no folder the names would have overruled
- **GIVEN** a repository whose file list git cannot read, holding a force-added source file and
  no `build`, `out`, `android` or other ambiguously named folder
- **WHEN** the repository is analyzed
- **THEN** the walk reports the list as unreadable

#### Scenario: A submodule subtree with nothing in the list
- **GIVEN** a superproject whose submodule is on disk and whose gitdir has been removed, for
  which git's listing exits successfully and omits that subtree
- **WHEN** the repository is analyzed
- **THEN** the walk reports the list as partial

#### Scenario: git's file list is incomplete

- **GIVEN** a git that rejects `--recurse-submodules`, or a filename that fails the UTF-8 decode
- **WHEN** the repository is analyzed
- **THEN** the names git did give are used, and the walk reports the list as partial

### Requirement: EveryTrackedPathIsIndexedOrNameable

A path git tracks SHALL be indexed or SHALL be nameable as skipped tracked source. A path that is
no longer a directory on disk SHALL make its whole tracked subtree nameable, not only itself.
Content already indexed under another path SHALL NOT be named as skipped. The file cap,
`filePolicies` and the protected exclusions SHALL still apply inside a folder git opened.

#### Scenario: Two spellings in git, one file on disk
- **GIVEN** git tracks `src/Thing.ts` and `src/thing.ts` with different content, and the filesystem
  folds case
- **WHEN** a tool reports a symbol declared only in the spelling not on disk as absent
- **THEN** the answer names that path and says the content committed there is in no file it could
  open
- **AND** nothing is said about a spelling whose committed content is the content on disk

#### Scenario: A comparison git cannot make
- **GIVEN** two spellings of one path, where the file on disk is a symlink or git was told not to
  compare it to the work tree (`--assume-unchanged`, `--skip-worktree`)
- **WHEN** the answer decides whether the committed content is in a file it could open
- **THEN** it reads the bytes on disk rather than git's record of them, and names the path when
  they differ

#### Scenario: Git's tracked list changes and no file does
- **GIVEN** a repository whose source files are unchanged since the last analysis
- **WHEN** git's tracked list changes — a path force-added under a skipped folder, or untracked
- **THEN** the next `analyze` re-analyzes rather than reporting the source unchanged, so the
  disclosure is neither stale nor absent

#### Scenario: The record is gone and the source is not
- **GIVEN** an analysis whose run wrote the skipped-source record, and the record has since been
  deleted
- **WHEN** `analyze` runs again with no source change
- **THEN** it re-analyzes rather than reporting the source unchanged, so the record comes back

#### Scenario: Tracked source under a committed dependency tree
- **GIVEN** source files git tracks under `node_modules/`, `vendor/`, a cache or a virtualenv
- **WHEN** a tool answers a name it cannot find, and that answer already has something else to
  disclose
- **THEN** it says how many such files were not indexed, and names none of them
- **AND** where the answer has nothing else to disclose it says nothing, because the same sentence
  on every answer forever is noise, not a finding; the count stays in the record

#### Scenario: A folder the live lane must watch
- **GIVEN** a folder the repository gitignores with source git tracks inside it
- **WHEN** the watcher decides whether to watch that folder and file
- **THEN** it watches them, so a file `analyze` indexes is not dropped by the live lane
- **AND** an exclusion the operator configured still keeps it out

#### Scenario: The one file on disk is itself skipped
- **GIVEN** two spellings of one path, where the single file on disk is excluded, ignored, or past
  the walk's cap
- **WHEN** a tool reports a symbol declared only in the committed content as absent
- **THEN** the answer names the spelling whose content is in no file the walk opened, and not only
  the path it skipped

#### Scenario: A walk rooted below the repository
- **GIVEN** a walk rooted at a subdirectory of the repository, and a colliding path whose file on
  disk differs from what git holds
- **WHEN** the answer decides whether the committed content is in a file it could open
- **THEN** it reaches the same conclusion it reaches from the repository root

#### Scenario: One index entry, two spellings on disk
- **GIVEN** a case-only rename on a case-folding checkout: git holds one entry and the file on
  disk is spelled differently
- **WHEN** a tool answers a name it cannot find
- **THEN** the answer does not say git tracks a second path differing only in case

#### Scenario: Collisions past the examination cap
- **GIVEN** more colliding spellings than the walk examines
- **WHEN** a tool answers a name it cannot find
- **THEN** the answer says how many collisions it did not examine and that it says nothing about
  them
- **AND** does not count them as source files it established were skipped

#### Scenario: A spelling only git holds
- **GIVEN** git tracks `build/Hand.ts` and the disk spells that file `build/hand.ts`
- **WHEN** a tool reports a symbol declared only there as absent
- **THEN** the answer names `build/Hand.ts` and says the two spellings disagree

#### Scenario: A walk that stopped at its cap
- **GIVEN** the walk stopped at the `maxFiles` cap with a file it could not add
- **WHEN** a tool reports a symbol as absent
- **THEN** the answer says the index holds part of the repository and says nothing about the rest

#### Scenario: A cap no file was denied at
- **GIVEN** the walk filled the cap and gave up scanning before meeting another indexable file
- **WHEN** a tool reports a symbol as absent
- **THEN** the answer says it did not assess whether any file lies past that point

#### Scenario: A name the lookup declines
- **GIVEN** the index is partial and the name asked about is too short or too common to scan for
- **WHEN** a tool reports it as absent
- **THEN** the answer still says what is true of the whole index

#### Scenario: A tracked directory that is a pipe on disk
- **GIVEN** git tracks `src/widget/alpha.ts`, and `src/widget` is a pipe on disk
- **WHEN** a tool reports a symbol declared only there as absent
- **THEN** the answer names `src/widget/alpha.ts`, not only `src/widget`

#### Scenario: The reason names what is really wrong
- **WHEN** a file is named because a folder above it is not a directory on disk
- **THEN** the answer says a folder above it is the problem, and asks for that directory to be
  restored rather than the file

#### Scenario: One directory reachable twice
- **GIVEN** a tracked directory reachable both directly and through a symbolic link to it
- **WHEN** the repository is analyzed
- **THEN** its files are indexed once, and no path whose file arrived is named as skipped

#### Scenario: A file the first path did not admit
- **GIVEN** the same two paths, and an ignore rule that rejects the file under the path the walk
  met the directory by first, while git tracks it under the other
- **WHEN** a tool reports a symbol declared only in that file as absent
- **THEN** the answer names the file, and says this directory was indexed under another path

#### Scenario: The cap inside an opened folder
- **GIVEN** three force-added source files in a gitignored `build/`, and a cap of two files
- **WHEN** the repository is analyzed
- **THEN** two files are indexed and the walk reports the corpus as truncated

#### Scenario: A committed bundle, wherever it sits
- **GIVEN** git tracks a minified bundle inside a folder git opened, under a folder the walk never
  opens, and one level deeper inside a pruned subtree
- **WHEN** a tool reports a symbol whose text is in one of them as absent
- **THEN** every one of them is nameable, by one rule shared by both recording lanes

#### Scenario: git and the disk spell a folder differently
- **GIVEN** a case-insensitive filesystem where git tracks `Build/hand.ts` and the folder on disk
  is `build`
- **WHEN** a tool reports a symbol declared only there as absent
- **THEN** the answer names `Build/hand.ts`, says the two spellings differ, and asks for them to
  be made to agree rather than offering an include that is matched against the other spelling

#### Scenario: A committed binary with no extension
- **GIVEN** git tracks `bin/tool`, a compiled binary, beside a hand-written `bin/keep.ts`
- **WHEN** the repository is analyzed
- **THEN** `bin/keep.ts` is indexed and `bin/tool` is not named as skipped source

### Requirement: GeneratedOutputNeverCrowdsOutTheRepositorysOwnSource

A file a generator wrote SHALL be recognised by its own name as well as by the folder it sits in.
Such records SHALL hold only a share of the record budget, SHALL be read last, and SHALL be counted
apart from the repository's own source — whether they were read, dropped at the budget, or left by
a bounded lookup. One file SHALL have one record.

#### Scenario: A repository that commits its build
- **GIVEN** thousands of committed bundles and one force-added hand-written file
- **WHEN** a tool reports the symbol declared in that file as absent
- **THEN** the answer names that file, and the bundles are counted in their own clause

#### Scenario: A bundle outside a generated-output folder
- **GIVEN** committed minified bundles under a folder with an ordinary name
- **WHEN** an answer counts the records it did not read
- **THEN** they are counted as files a generator wrote, not as source files git tracks

### Requirement: EveryRemedyOfferedIsOneThatWorks

A remedy named beside a skipped tracked file SHALL be one that lifts THAT file. The
`includePatterns` configuration key SHALL NOT be offered: a repository-authored include is gated
on the repository's own ignore files, which a committed build folder is force-added past. The
remedy SHALL be the trusted-lane flag, or an action naming the rule that really denied the file.

#### Scenario: A force-added file in an ignored folder
- **GIVEN** `dist/` in `.gitignore` and a force-added `dist/hand.ts`
- **WHEN** a tool names it as skipped tracked source
- **THEN** the remedy is the include FLAG, and the answer does not name the `includePatterns` key
  or ask for a further re-run

#### Scenario: A rule with no setting behind it
- **WHEN** a file is excluded because it sits inside OpenLore's own output folder
- **THEN** the answer names that output location, not a configuration key that does not exist

#### Scenario: A link whose target is outside the repository
- **WHEN** a tracked path is a symbolic link leading outside the repository
- **THEN** the answer says the target is outside it, and never offers to index the real path

### Requirement: GitPresenceIsDecidedFromDisk

Whether a repository is present SHALL be decided from what is on disk, never from git's message
text, which is translated and which a work tree with a pruned gitdir shares with a directory that
holds no repository at all.

#### Scenario: A work tree whose gitdir is gone
- **GIVEN** a linked worktree holding committed source whose gitdir has been pruned, for which
  git says `not a git repository`
- **WHEN** the repository is analyzed
- **THEN** the walk reports the list as unreadable, not that there is no repository
