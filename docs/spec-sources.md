# Spec sources

OpenLore needs no spec framework. Every answer computed from code, tests and decisions works the
same with none. When a repository does keep written intent, OpenLore reads it where it is, and
never writes to it.

This page is the one place that states what is read, the limits, and which features still read
OpenSpec only.

## What is read

Six sources, checked in this order. Every source that is present is read.

| Source id | Present when | Read | Item kinds |
|---|---|---|---|
| `openspec` | `<openspecPath>/specs/<domain>/spec.md` exists. With no `openspecPath`: `openspec/specs/` holds a Markdown file, or `docs/specs/` or `specs/` holds a spec with a `### Requirement:` heading | `specs/<domain>/spec.md` | requirement, scenario |
| `spec-kit` | `.specify/` is a folder, or a `specs/<feature>/spec.md` has an `FR-NNN` line and no `### Requirement:` heading | `specs/<feature>/spec.md` and `tasks.md` | requirement, scenario, task |
| `bmad` | `_bmad/` is a folder | Under `_bmad-output/` only: `prd-*.md`, `program-*.md`, `initiative-*.md`, `epic-*.md`, `arch-*.md`, `story-*.md`, `bug-*.md`, `spike-*.md` | requirement, decision, task |
| `adr` | `docs/adr`, `docs/decisions`, or a folder in [`adrPaths`](configuration.md#spec-sources) holds a Markdown file | Each Markdown file, one level deep | decision |
| `markdown-requirements` | A Markdown file that git tracks, outside the sources above, has 3 or more requirement sentences | Those files | requirement |
| `tests` | The repository has no OpenSpec corpus, and git tracks a test file in TypeScript, JavaScript, Python or Go | Test titles | test-intent |

An item is a line of written intent with its `file` and 1-based `line`. It is found text. It is
never a record that governs code, and a test title is a name, not proof that the code does it.

### What each reader takes

- **Spec Kit** (layout confirmed at release `v1.5.0`): `- **FR-001**: …` lines, numbered
  `**Given** … **When** … **Then** …` lines under a `### User Story N` heading, and `tasks.md`
  checkboxes. `plan.md` is not read. A feature folder set with `SPECIFY_FEATURE_DIRECTORY` outside
  `specs/` is not read.
- **BMAD** (layout confirmed at release `v7.2.1`): requirement lines that start with an id
  (`E01-REQ-01`, `REQ-1`, `CAP-1`, `FR1`), `### AD-1 — Title` headings, and in story, bug and spike
  files the acceptance criteria, `Verify:` lines and checkboxes. The older `.bmad-core/` and
  `docs/prd.md` layout is not read. An output folder set with `core.output_folder` is not read.
- **ADR folders**: the Nygard shape (`## Status`, `## Decision`) and the MADR shape
  (`## Decision Outcome`) give the title, the status, and the first paragraph of the decision. Any
  other Markdown file gives its title only. `README.md`, `index.md` and files with `template` in
  the name are skipped.
- **Markdown requirements**: sentences, not headings. A sentence counts when it has the whole
  upper-case word `SHALL`, `MUST` or `SHOULD`, or the EARS shape (upper-case `WHEN`, `WHILE`, `IF`
  or `WHERE`, then `the`, then `shall`). Only paragraphs and list items are read. Lower-case
  "must" never counts, and a keyword inside code or a quotation does not count. The count is a
  lower bound: a requirement written another way is not listed.
- **Test titles**: the title of `describe`, `it` and `test` (TypeScript, JavaScript), the name of
  `def test_*` (Python) and `func Test*` (Go). A TypeScript or JavaScript title is listed only
  when it is one plain string literal. Test files in other languages are not read. Test titles alone never count as a spec
  source: with nothing else, the state is "no spec source".

### Limits

Each limit is a refusal with a reason, never a silent skip: what was found and not read is named
in the `notAssessed` field of the answer.

| Source | Files | Bytes per file | Bytes per call | Time per call | Items per file |
|---|---:|---:|---:|---:|---:|
| Spec Kit | 1,000 | 256 KB | 16 MB | 400 ms | 500 |
| BMAD | 1,000 (2,000 folders, 10 levels) | 256 KB | 16 MB | 400 ms | 500 |
| ADR folders | 1,000 (32 `adrPaths` entries) | 256 KB | none | none | 2 |
| Markdown requirements | 2,000 | 1 MB | 16 MB | 400 ms | 200 |
| Test titles | 2,000 | 512 KB | 24 MB | 400 ms | 500 |

No reader follows a symbolic link. A folder with more than 20,000 entries is not read. Markdown
requirements and test titles read only files that git tracks, so a folder that is not a git
repository gives none.

## Where the items appear

| Surface | What it returns |
|---|---|
| `orient` MCP tool, and `openlore orient --json` | `specDomains` (OpenSpec only). `adrItems` (up to 5) and `specItems` (up to 5): the items that share a word with the task. `adrItemsMatched` or `specItemsMatched` when more matched. `specSources: { found, lookedFor }` when there is no OpenSpec corpus, or when another source is present |
| `search_specs` MCP tool | `results` (OpenSpec only, from the spec index). `adrItems` and `specItems`, each up to `limit`, and `specSources` under the same rule. With a `domain` or `section` filter, only OpenSpec is searched |
| `verify_claim` kind `decision-governed` | An ADR that names the symbol as a whole identifier (3 characters or more) is listed in `receipt.notGoverning` as `found in ADR folder, not anchored`. It never changes the verdict |

Items are matched by whole words of the task or query, most words first; each carries
`matchedTerms`. They are never mixed into `results` or `specDomains`.

Not served: the text output of `openlore orient` (use `--json`), and the short block the prompt
hook injects.

## What "no spec source found" means

`no spec source found (looked for: …)` is a state of the repository. It is not an error and not
an empty result. The answer names the sources it looked for:

- `orient` and `search_specs` look for all six. With an OpenSpec corpus they leave out test
  titles, and `lookedFor` names five.
- Every other answer looks for `openspec` only (see the next section).

A number that needs specs is `null` with `reason: "no-spec-source"`, never `0`. An answer never
tells you to run `openlore generate`.

"Not assessed" means OpenLore did not check, and says why. It never means "checked, and nothing
was wrong". `hasDrift: false` beside `reason: "no-spec-source"` is not a proof that code and specs
agree.

## Features that read OpenSpec only

Spec drift, the requirement-to-code mapping and spec coverage need a code anchor under each
requirement (`- **Implementation**: …`, see [spec link index](spec-link-index.md)). Only OpenSpec
has one. These features read OpenSpec only:

| Feature | With no OpenSpec corpus |
|---|---|
| `openlore drift`, `check_spec_drift`, the drift part of `blast_radius` and `get_handoff_briefing` | Spec drift is not assessed. `openlore drift` exits `0` |
| `get_mapping`, `openlore mapping refresh`, `audit_spec_coverage` | Mapping is `unavailable` with `reason: "specs-unavailable"`; coverage numbers are `null` |
| `get_test_coverage`, `openlore test` | `coveragePercent` is `null` |
| `generate_tests` | No file, with a message |
| `list_spec_domains`, `get_spec`, `prepare_spec_repair` | No domain; `get_spec` and repair say the spec was not found |
| Decision sync (`sync_decisions`, `openlore decisions --sync`) | Nothing is written. Decisions stay in `.openlore/decisions/` |
| `openlore doctor`, check `Spec source` | `none`, with status ok |
| The spec index built by `openlore analyze` | Skipped, with a note |

**Known gap.** In a repository whose only sources are Spec Kit, BMAD, ADR folders or Markdown
requirements, the features in this table say `no spec source found (looked for: openspec)`, and
`doctor` shows `Spec source: none`. The sentence is exact about what was looked for, but it does
not yet say "not assessed: this source has no code anchors". Read it as "no OpenSpec corpus".
`orient` and `search_specs` do name the other sources in that repository.

Two commands still print `Run "openlore generate" first` when there is no OpenSpec corpus:
`openlore digest` and `openlore verify`. Both work on OpenSpec-format specs only; generation is
one way to get them, not a requirement of OpenLore.

## Commands that write OpenSpec-format files

OpenLore creates no spec folder at install or first run. These commands write OpenSpec-format
files, and create the folder they write:

- `openlore generate` writes `<spec root>/specs/<domain>/spec.md`. It needs an LLM provider.
- `generate_change_proposal` writes `<spec root>/changes/<slug>/proposal.md`.
- Decision sync writes into an OpenSpec corpus that already exists, and creates none.

`prepare_spec_generation` returns evidence for an OpenSpec-format spec and writes nothing; it
works with no `openspec/` folder. The spec root is `openspecPath`, or `openspec` when the key is
absent. See [OpenSpec integration](OPENSPEC-INTEGRATION.md) for the format.
