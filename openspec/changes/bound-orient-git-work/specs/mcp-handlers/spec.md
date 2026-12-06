# mcp-handlers spec delta

## ADDED Requirements

### Requirement: ProvenanceChecksAreBatched

One request SHALL resolve its git frame — the repository prefix and the base ref — once per
analyzed root, and SHALL then classify the provenance of all that root's files and directories with
at most two batched reads that git answered, each one `git status` and one `git diff`, whatever the
number of paths.

The first read SHALL be no wider than the paths that asked for it: a path SHALL be named in the
pathspec itself rather than by its parent, so a question about a single path reads that path and
its own subtree. A batch of more than 64 paths MAY be rolled up to enclosing directories, one level
at a time, and to the analyzed root only when it cannot be rolled up further; rolling up SHALL NOT
change any label.

A read git could not answer SHALL NOT be kept for the rest of the request. A write SHALL end the
reuse of every read taken before it, in the writing request and in every other request in flight,
and the reads taken after it do not count against the bound above.

Labels SHALL equal the single-path result, except for a path shape that has no sound reading in the
analyzed root's frame, which SHALL be `local-unreviewed`. A path SHALL be matched in every spelling
git may report it under, including the precomposed and decomposed forms of its name. A path that cannot be classified SHALL be
`local-unreviewed`. A read SHALL compare paths in one frame: the repository's, which is the frame
`git status` reports in and the frame `git diff` reports in only when asked.

A batched read describes one instant. When the request itself writes repository content, the read
SHALL be taken again, so no request reports its own fresh bytes as `reviewed-corpus`.

#### Scenario: Many decision files

- **GIVEN** a repository with 200 decision files
- **WHEN** `orient` runs
- **THEN** the git frame is resolved once, provenance then uses at most two batched reads, and each
  file has the same label as before

#### Scenario: One question is one narrow read

- **GIVEN** a request that asks for the provenance of a single path
- **WHEN** provenance is classified
- **THEN** the read is limited to that path and what lies under it — not to its parent, and not to
  the whole analyzed root — so a sibling folder's content is neither read nor able to change the
  answer

#### Scenario: Another request writes while this one holds a read

- **GIVEN** two requests served at once, the first holding a read that covers a path
- **WHEN** the second writes repository content and the first then asks about that path
- **THEN** the first request reads again rather than answering from before the write

#### Scenario: A read git could not answer

- **GIVEN** a request whose first read failed
- **WHEN** it asks about a path again
- **THEN** the read is taken again rather than inherited, and the first failure labels no later path

#### Scenario: The batch fails

- **GIVEN** git cannot read the base
- **WHEN** provenance is classified
- **THEN** each affected path is `local-unreviewed`

#### Scenario: A path shape with no sound reading

- **GIVEN** a requested path that is absolute, climbs out of the analyzed root, or carries pathspec
  magic
- **WHEN** provenance is classified
- **THEN** the path is `local-unreviewed`, and no such shape is ever `reviewed-corpus`

#### Scenario: The analyzed root is below the repository root

- **GIVEN** an analyzed root below the repository root, in a repository that configures
  `diff.relative`
- **WHEN** a file under the analyzed root differs from the base
- **THEN** that file is `local-unreviewed`, and content outside the analyzed root does not change
  its label

#### Scenario: The request writes repository content

- **GIVEN** a request that has already classified a path
- **WHEN** it writes a file and then asks for that file's provenance
- **THEN** the answer is `local-unreviewed`
