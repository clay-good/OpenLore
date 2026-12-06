# mcp-handlers spec delta

## ADDED Requirements

### Requirement: NotFoundNamesSkippedTrackedSource

When a symbol is not found, and its name appears in a git-tracked source file the walker skipped,
the answer SHALL name the file or folder and the skip reason, and the action that reaches it when
there is one. Every tool that reports a named symbol as absent from the code graph SHALL do this.
The skip reason SHALL name the layer that rejected the file, and an action SHALL be offered only
where it would actually reach the file.

#### Scenario: The tool whose purpose is this question

- **GIVEN** a symbol declared only in a tracked file the walk skipped
- **WHEN** `explain_retrieval_miss` answers `not-indexed` for it
- **THEN** the answer names the file, the reason and the action that reaches it

#### Scenario: The search that found nothing

- **GIVEN** a symbol declared only in a tracked file the walk skipped
- **WHEN** `search_code` matches nothing for that name
- **THEN** the empty answer carries the record of what was skipped, rather than reading as a
  finished one

#### Scenario: There is no retrieval index at all

- **GIVEN** a repository whose retrieval index has not been built
- **WHEN** `explain_retrieval_miss` answers `not-indexed` because nothing was looked up
- **THEN** the answer does not name a skipped file, because it did not look for one

#### Scenario: A task written in prose

- **GIVEN** a repository with skipped tracked source and a task such as `fix the iOS build`
- **WHEN** a tool reports no match for a phrase rather than for a named symbol
- **THEN** no file is named, because no symbol was named

#### Scenario: A source file skipped as binary

- **GIVEN** a function declared only in a tracked source file that contains a NUL byte
- **WHEN** `analyze_impact` is called for it
- **THEN** the answer names the file and says it was skipped as binary

#### Scenario: A symbol in an excluded folder

- **GIVEN** a function declared only in a tracked folder that `excludePatterns` names
- **WHEN** `verify_claim` is called for it
- **THEN** the answer names the folder and the `--include` flag

#### Scenario: No setting would lift the exclusion

- **GIVEN** a function declared only in a tracked file a `filePolicies` rule denies
- **WHEN** a tool reports it as absent from the code graph
- **THEN** the answer names `filePolicies` and offers no setting

#### Scenario: The record of what was skipped cannot be read

- **GIVEN** a present `skipped-source.json` that is unreadable, truncated or of another version
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer says the record could not be read, rather than that nothing was skipped

### Requirement: SkippedSourceAnswersClaimOnlyWhatWasRead

The answer SHALL name only files that could be this repository's own source, SHALL claim a textual
match at a line rather than a declaration, and SHALL say what its bounded lookup did not read.

An answer about one file the tool already read is not such an answer: it names that file and its
own cause. A record whose reason is not one the answer can explain SHALL be dropped rather than
restated.

#### Scenario: The symbol name appears in a spec file

- **GIVEN** a tracked `openspec/specs/x/spec.md` whose prose names the symbol
- **WHEN** a tool reports that symbol as absent from the code graph
- **THEN** the answer does not name the spec file

#### Scenario: The lookup could not read everything

- **GIVEN** more skipped records than the lookup reads, or a record whose file cannot be read
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer says how many such files it did not look at

### Requirement: SkippedSourceAnswersCarryOneActionAndNoCommonName

The answer SHALL carry exactly one action, and that action SHALL be one the named reason really
allows: a setting only where that setting lifts it, and otherwise what the cause itself permits —
reading the file, changing the rule that denied it, or granting the access it needs.


#### Scenario: The action takes effect by itself
- **GIVEN** a named file the `--include` flag would index
- **WHEN** a tool reports a symbol declared there as absent
- **THEN** the action is one command that both includes the file and re-analyzes, so it names no
  second step

#### Scenario: A gap with nothing to do about it

- **GIVEN** a named file whose skip reason no setting lifts, beside an incomplete git file list
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer carries one action, and no second one

#### Scenario: A rule the config lane cannot lift

- **GIVEN** a named file skipped because the repository's own `.gitignore` matches it
- **WHEN** a tool reports a symbol declared there as absent
- **THEN** the action is the trusted lane that can lift it, not a config setting that cannot

#### Scenario: A reason no setting lifts

- **GIVEN** a named file skipped for holding a NUL byte, behind a symlink, or in an unreadable
  directory
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the action is what that cause allows, and names no rule that was not named

#### Scenario: A lookup that read only part of the record

- **GIVEN** more skipped records than the lookup opens, on a repository whose git list was whole
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer still carries one action

### Requirement: SkippedSourceAnswersNameOnlyWhatTheyCanStand

A name that source holds as syntax or as a built-in type SHALL NOT be looked for. A reason SHALL
describe the layer that really rejected the file, for every lane that can write it. An incomplete
git file list SHALL be stated beside a named file as well as in place of one: one named file is
not evidence that the record is whole.

#### Scenario: A name every file contains

- **GIVEN** a repository with skipped tracked source
- **WHEN** a tool reports `string`, `export` or another such name as absent
- **THEN** the answer names no file

#### Scenario: A path OpenLore can never read
- **GIVEN** git tracks a path that is a pipe, a socket, a device or a symbolic link
- **WHEN** a tool reports a symbol as absent from the code graph
- **THEN** the answer names that path and what is wrong with it, rather than counting it among
  the files it could not examine and asking for a re-run that rewrites the same record

#### Scenario: Committed build output is not called this repository's source
- **GIVEN** more records under a folder named for build output than the lookup opens
- **WHEN** a tool reports a symbol absent from the code graph and no record's text holds the name
- **THEN** the answer does not count them as source files, does not advise indexing them, and
  says how many it did not look at

#### Scenario: A folder the walk does not open
- **GIVEN** a hand-written source file git tracks under a folder named for build output that git
  may not overrule, such as `dist/`
- **WHEN** a tool reports a symbol declared only there as absent
- **THEN** the answer names the file and the folder, rather than reading as "no such symbol"

#### Scenario: A folder pruned under a generated-file rule

- **GIVEN** tracked source under a folder called `assets.map`
- **WHEN** a tool reports a symbol declared there as absent
- **THEN** the reason says a rule matched the name of a folder above it, not that the file is a
  lock file or an archive

#### Scenario: A file named beside an incomplete list

- **GIVEN** an incomplete git file list and a skipped file whose text holds the name
- **WHEN** a tool reports that symbol as absent from the code graph
- **THEN** the answer names the file and says the list was incomplete
