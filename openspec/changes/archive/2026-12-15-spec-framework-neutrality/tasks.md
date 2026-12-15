# Tasks

One small PR per group; groups 1-2 are the first slice. This change edits only its own folder;
builders edit `src/`, `docs/`, `skills/`, `examples/`, `plugin/` later. Lines are from main at
`0dd75dbef`. "Beside" = the existing `.test.ts` next to each named file.

## 1. First run creates no spec folder; a missing CLI is not assessed

- [x] 1.1 No `createOpenSpecStructure` at first run (`src/api/init.ts:80-88`, `cli/commands/init.ts:186-189`);
  drop the `'Creating openspec directory'` step and match (`install/index.ts:127-132, 166`) and the
  `--fresh-spec-directory` use (`analyze.ts:430`; flag stays parsed). Tests: both `init.test.ts`,
  `install.test.ts`, `cold-start-bootstrap.test.ts`. Done when: no new `openspec/`; an existing one is untouched.
- [x] 1.2 `generate` creates what it writes (`openspec-writer.ts:166-168`). Test: `src/api/generate.test.ts`.
  Done when: with no `openspec/`, mock-provider generate creates `openspec/specs/`.
- [x] 1.3 `.gitignore`: `addToGitignore` / `ensureGitignored` (`gitignore-manager.ts:63-94`) write
  exactly `.openlore/` (no comment, no blank line) and skip when `git check-ignore -q .openlore/`
  succeeds; first-run output says it once (`src/api/init.ts:93`, `src/cli/commands/init.ts:215`).
  Test: `gitignore-manager.test.ts`. Done when: first run adds 1 line; a rerun or ignored repo adds 0.
- [x] 1.4 Missing `openspec` binary is `not-assessed` in `src/cli/commands/change-status.ts`:
  `ValidationReceipt` gains `assessed?: false` and `reason?`; `validateWithOpenSpec` maps
  `ENOENT`/`EACCES`; verdict, `archivableCandidate` and text use it. Test: `change-status.test.ts`.
  Done when: with no `openspec` on `PATH`, JSON has `"assessed": false` + reason, text says `validates:
  not assessed (…)`, the verdict equals the passing one, and `archivableCandidate` is false.

## 2. Honest answers when there is no spec source

- [x] 2.1 `orient` (`mcp-handlers/orient.ts:214-232, 405-430`): optional `specSources: { found,
  lookedFor }` when no source is found; classify it in `confidence-boundary.ts`. Tests:
  `orient.test.ts`, `completeness-invariant.test.ts`. Done when: no spec folder gives `specDomains: []`
  plus `specSources.found: []`, and a repo with `openspec/` returns the same bytes as before.
- [x] 2.2 "run `openlore generate`" → `reason: "no-spec-source"` + `lookedFor` in `semantic.ts`,
  `analysis.ts`, `spec-link-service.ts`. Tests: beside. Done when: no response there names `openlore generate`; each names the reason.
- [x] 2.3 `get_test_coverage` with no spec source: `coveragePercent: null` + reason + `note: "no spec source found (looked for: …)"`, never 0 (`coverage-analyzer.ts`,
  `types/test-generator.ts`, `tool-dispatch.ts`). Test: beside. Done when: no source → `null`; 0 of 4 covered → 0.
- [x] 2.4 CLI text: `src/cli/commands/drift.ts:680-683` (exit code stays 2), `src/api/drift.ts:76`,
  `doctor.ts:699-716, 1261` (text "Spec source", status `ok` when none), `analyze.ts`,
  `analysis-indexes.ts`. Tests: beside. Done when: `openlore drift` with no source exits 2 with "no
  spec source found; spec drift not assessed," and `doctor` shows no warning for it.
- [x] 2.5 Decision sync and handoff name the skip: `src/cli/commands/decisions.ts` ("no OpenSpec
  corpus; decision kept in `.openlore/decisions/`"), `mcp-handlers/decisions.ts` (`sync_decisions`
  returns `skipped` with the reason), `mcp-handlers/handoff.ts:87-111, 294-303`. Tests:
  `decisions-record.test.ts`, beside. Done when: each of the 3 names the skip and creates no folder.

## 3. Config

- [x] 3.1 `openspecPath` optional: `src/types/index.ts:22, 426`, `config-schema.ts:333` (not
  `required`), `config-manager.ts:115-119, 146-149, 283` (no backfill without an OpenSpec corpus),
  `src/pi/extension.ts:104, 609`. Tests: beside. Done when: a config without the key validates with 0
  findings, one with it reads as before, and `tsc` passes with every reader handling `undefined`.
- [x] 3.2 New optional `adrPaths: string[]` (read-only ADR folders, confined to the repo):
  `src/types/index.ts`, `config-schema.ts:302-331, 346`. Test: `config-schema.test.ts`. Done when: a
  wrong type and an outside path each give a named finding; listed in `docs/configuration.md` (11.4).

## 4. The interface, with OpenSpec behind it (no behavior change)

- [x] 4.1 New `src/core/spec-sources/types.ts` and `index.ts`: `SpecSource`, `SpecItem`,
  `detectSpecSources`, `listSpecItems`, the fixed order. Test: `index.test.ts` (new). Done when: with
  zero adapters it returns `found: []` and the 6 ids in `lookedFor`. Built (2026-11-15) with
  `lookedFor` = the registered adapters only (`[]` with zero adapters), so it never names a source
  that was not checked; a test binds `SPEC_SOURCES_LOOKED_FOR` to the registry.
- [x] 4.2 New OpenSpec adapter `spec-sources/openspec.ts` wrapping `loadSpecCorpus`
  (`spec-link-service.ts:116`) and one shared heading parser; point `buildSpecMap`
  (`spec-mapper.ts:299-330`) and `detectExistingSpecDir` (`config-manager.ts:403-424`) at it. Tests:
  `openspec.test.ts` (new), beside. Done when: `SpecMap`/`loadSpecCorpus` output here is byte-equal
  before and after; a bare `specs/001-x/spec.md` with no `### Requirement:` is not OpenSpec.
- [x] 4.3 Move the other listers to the adapter, one commit per file: the sites that list
  `<root>/specs/<domain>/spec.md` (`analysis-indexes.ts`, `spec-vector-index.ts`,
  `digest-generator.ts`, `mcp-handlers/semantic.ts`, `mcp-handlers/orient.ts`, `doctor.ts`). Tests:
  beside. Done when: the unit suite passes with no snapshot change and `grep -n "readdir"` in those
  files finds no direct spec listing.
  Built (2026-11-15): `readSpecFolderNames` (one level, links included) and `findNestedSpecFiles`
  (depth-bounded) keep each caller's results; `doctor.ts` only checks the folder exists. Open: the
  spec index and `list_spec_domains` follow a symlinked domain folder, the spec map does not.

## 5. Hard-coded `openspec` sites honor `openspecPath`

- [x] 5.1 Handlers `orient.ts`, `blast-radius.ts`, `semantic.ts`, `change.ts`, `working-set.ts`.
  Tests: beside. Done when: `openspecPath: "docs"` serves `docs/specs/<domain>/spec.md` from all 5.
  Built: `orient`, `blast-radius`, `semantic` (#771, #773); `generate_change_proposal` writes
  `<spec root>/changes/<slug>/proposal.md`; `working_set_context` reads the store's own `openspecPath`.
- [x] 5.2 CLI and Pi: `src/cli/commands/{change-status,test,analyze,digest,import,doctor,refresh-stories}.ts`,
  `src/cli/manifest/emit.ts`, `src/pi/extension.ts`. Tests: beside. Done when: the `docs` fixture
  gives the same results as the default layout for each command.
  Built: `change-status` reads the moved corpus and reports the OpenSpec CLI check as not assessed
  there (the CLI finds only `openspec/`); `digest` reads and `--save`s at the root; `doctor`,
  `refresh-stories`, `import`, `manifest emit` and Pi's spec index use it. `analyze` already did;
  `test` reads specs through `scenario-parser` (5.3). `analyze`'s `defaultSpecsDir` stays the
  default on purpose (an empty folder there is OpenLore's own).
- [x] 5.3 Core: `codebase-digest.ts`, `scenario-parser.ts`, `corpus-intent-review.ts`, `git-diff.ts`,
  `decisions/extractor.ts`, `verification-engine.ts`, `artifact-generator.ts`, `adr-generator.ts`.
  Tests: beside. Done when: `grep -rn "'openspec/\|\"openspec/\|\`openspec/" src --include="*.ts"`
  outside tests, the OpenSpec adapter, the generator and `src/constants.ts` returns 0 lines.
  Built: `codebase-digest` (#773), `scenario-parser`, `extractor`, `verification-engine`,
  `artifact-generator` follow the root. `git-diff` and `corpus-intent-review` key corpus files
  under `openspec/` on purpose (a canonical namespace mapped to the configured root on disk), and
  `adr-generator` paths are mapped the same way by the spec writer. The grep now finds no path
  OpenLore reads or writes: comments, the `test` help example, the uninstall note (11.1), the
  text saying the OpenSpec CLI looks for `openspec/` (`spec-workflow.ts`), and the unused
  `errors.openspecExists` message. Review also moved `view --spec` to the root, and confined the
  sites that passed the raw value on (`orient` domain count, corpus integrity in `doctor` and
  `enforce`, `handoff`, `check_architecture`, CLI/API/MCP drift). Readers use the configured path
  as written while it stays in the project, even when it is a folder symlinked from elsewhere
  (`readerOpenspecDir`); writes are confined (`digest --save` included). Config warnings go to
  stderr, so `--json` output stays valid.
  Open, as on main: `change-status`, `working_set_context` and the Pi spec index refuse a
  symlinked corpus folder (confined reads), and `digest`/`drift` fail on one; `enforce`
  corpus-intent findings name the canonical `openspec/…` key for a moved corpus.

## 6. Adapter: Spec Kit

- [x] 6.1 Confirm the layout against `templates/spec-template.md` in the github/spec-kit repository at
  its latest release tag (record the tag); write it at the top of `spec-sources/spec-kit.ts` (new).
  Assumed: `.specify/`; `specs/<NNN-feature>/{spec,plan,tasks}.md`; `FR-NNN`; Given/When/Then.
  Test: `src/core/spec-sources/spec-kit.test.ts`. Done when: the comment names the tag.
  Built: confirmed at tag `v1.5.0` (commit `5e688358d1b016b4ea9ff0c06d463e0a526bdecf`, 2026-12-09),
  from `templates/spec-template.md`, `templates/tasks-template.md` and the feature-folder scripts.
  The assumed layout holds. The feature folder prefix is a number or a timestamp, so any
  `specs/<name>/spec.md` is read when `.specify/` is there.
- [x] 6.2 `FR-NNN` lines as `requirement`, scenarios as `scenario`, `tasks.md` checkboxes as `task`.
  Test: `spec-kit.test.ts`. Done when: `.specify/` plus `specs/001-x/spec.md` is detected as
  `spec-kit`, not `openspec`, and a repo with both `openspec/` and `.specify/` reports both.
  Built: `- **FR-001**: …` lines (id `spec-kit:specs/<feature>/FR-001`), numbered
  `**Given** … **When** … **Then** …` lines under `### User Story N` (`…/US1/scenario-1`), and
  `tasks.md` checkboxes (`…/T001`). `plan.md` is not read. A `spec.md` with a `### Requirement:`
  heading is an OpenSpec file and is left to that source. With no `.specify/`, a feature counts
  only when its `spec.md` has an FR line. Limits, each named in `notRead`: 1,000 files, 256 KB a
  file, 16 MB and 400 ms a call, 20,000 entries a folder, no symbolic link followed.
  Open: a feature folder set with `SPECIFY_FEATURE_DIRECTORY` outside `specs/` is not read.

## 7. Adapter: BMAD

- [x] 7.1 Confirm the layout against the BMAD-METHOD repository (bmad-code-org/BMAD-METHOD) at its
  latest release tag (record the tag): the install marker, where the PRD, architecture and story
  files are written, and how requirements (`FR1`-style lines) and acceptance criteria look. Write
  it at the top of `spec-sources/bmad.ts` (new). Assumed: `.bmad-core/` or `_bmad/`; `docs/prd.md`
  or sharded `docs/prd/`; `docs/architecture.md`; `docs/stories/*.md`. Test:
  `src/core/spec-sources/bmad.test.ts` fixture mirrors the confirmed layout. Done when: the comment
  names the tag.
  Built: confirmed at tag `v7.2.1` (commit `5b9138e610fb5f9d16e302b4be3f5f031f440864`, 2026-12-07).
  The assumed layout does NOT hold at this tag. The marker is `_bmad/`; output goes to
  `_bmad-output/` (the default of `core.output_folder`), in nested `program-` / `initiative-` /
  `epic-<slug>/` folders: `prd-<slug>/prd-<slug>.md`, `arch-<slug>/arch-<slug>.md` with
  `### AD-1 — Title` decisions, and `tickets/story-|bug-|spike-<slug>.md`. Requirement ids are
  `E<n>-REQ-<n>`, `REQ-<n>`, `CAP-<n>` and the older `FR<n>` forms, under `## Requirements` or
  `## Capabilities`. The reader follows the confirmed layout only.
  Open: the older `.bmad-core/` + `docs/prd.md` layout is not in this release and is not read; a
  folder set with `core.output_folder` is not read (when `_bmad/` is there and `_bmad-output/` is
  not, `notRead` says so).
- [x] 7.2 PRD requirement lines as `requirement`, architecture decisions as `decision`, story
  acceptance criteria and checkboxes as `task`. Test: `bmad.test.ts`. Done when: every item is
  listed with its line, a repo with `openspec/` and BMAD files reports both, and nothing is written.
  Built: requirement lines as `requirement` in epic, PRD and other documents; `### AD-n` headings
  as `decision`; in story, bug and spike files the requirement lines, `Verify:` lines,
  `## Acceptance Criteria` items and checkboxes as `task`. Front matter is not read. Same limits
  as Spec Kit, plus 2,000 folders and 10 levels. A BMAD `decision` is found text: it is never a
  governing decision (`verify_claim` is unchanged).

## 8. Adapter: ADR folders

- [x] 8.1 New `spec-sources/adr.ts`: read `docs/adr`, `docs/decisions` and `adrPaths`; MADR and
  Nygard shapes give title, status and decision text with `file` and `line`; other shapes the title
  only. Register it. Test: `adr.test.ts` (new). Done when: one fixture per shape lists `decision`
  items and the fixture tree hash is unchanged.
  Built: one item for the title and one for the decision text (`adr:<path>` and
  `adr:<path>/decision`), so two ADRs with one number keep two ids. Folders are read one level
  deep. Limits, each named in `notRead` with its reason and never a silent skip: no symbolic link
  is followed (file, folder, or parent folder), 256 KB a file, 1,000 files, 20,000 entries a
  folder, NUL bytes, text that is not UTF-8. `README.md`, `index.md` and `*template*` are not
  ADRs. `normalizeAdrPath` (`config-schema.ts`) is the one rule for the config finding and the
  reader; it also refuses the repository root. `SPEC_SOURCES_LOOKED_FOR` stays `['openspec']`: it
  is what the anchor-only answers check (drift, mapping, coverage, decision sync).
- [x] 8.2 `orient` and `search_specs` return ADR items; `verify_claim` `decision-governed` lists a
  matching ADR as "found in ADR folder, not anchored", never as governing (`orient.ts`,
  `semantic.ts`, `claim-verification.ts`). Tests: beside, Pi parity guard. Done when: a repo with
  only `docs/adr` gets ADR items in both tools and `specSources.found` is `["adr"]`.
  Built in `mcp-handlers/adr-items.ts`, called from `orient.ts`, `semantic.ts` and
  `claim-kinds-graph.ts` (where `decision-governed` lives). Both tools add `adrItems` (matched by
  the words of the task or query, with `matchedTerms`), `adrItemsMatched` when more matched than
  are listed, and `specSources`; `results` and `specDomains` hold OpenSpec only. An ADR is
  "matching" for `decision-governed` when its text names the symbol as a whole identifier (3
  characters or more); it goes in `receipt.notGoverning` and the verdict does not change. A file
  or folder that was found and not read is in `notAssessed`. `search_specs` with no index now
  carries a `coverage` verdict (it had none, which the dispatch contract reports).
  Open: tool descriptions do not name `adrItems` yet (10.1); the anchor-only answers still say
  `no spec source found (looked for: openspec)` in a repository that has only ADR folders.
  End-to-end proof: `adr.e2e.integration.test.ts`.

## 9. Adapters: markdown requirements, then tests as intent

- [x] 9.1 New `spec-sources/markdown-requirements.ts`: tracked `*.md` outside other sources; sentences
  with upper-case SHALL / MUST / SHOULD or the EARS shape "WHEN … THE … SHALL"; a file counts with 3
  or more matches. Test: `markdown-requirements.test.ts` (new). Done when: EARS and RFC 2119 fixtures
  list every sentence with its line, and a README with lower-case "you must" lists 0.
  Built: paragraphs and list items only (no heading, table, block quote, code, HTML, front
  matter). A sentence counts when it has a whole upper-case SHALL / MUST / SHOULD outside a code
  span and outside a quotation, or the EARS shape (upper-case WHEN / WHILE / IF / WHERE, then
  `the`, then `shall`). A sentence with no lower-case word, and the RFC 2119 boilerplate sentence,
  do not count. Files of the other sources are left out, also `specs/*/{spec,plan,tasks}.md`.
  Limits: 2,000 files, 1 MB a file, 16 MB and 400 ms a call. Measured: this repository gives 0 items (no
  README or doc sentence is taken for a requirement); before its example corpora were removed
  (#941) it gave 47 items in 10 files, 47 of 47 correct; 860 Markdown files of installed
  packages gave 4 items in 1 file, 4 of 4 correct.
  Open: a nested OpenSpec corpus that is not the configured one (`examples/x/openspec/specs`) is
  read as plain Markdown.
- [x] 9.2 New `spec-sources/tests.ts`: where `isTestFile` (`test-file.ts:97`) is true, list
  `describe` / `it` / `test` titles (TS, JS), `def test_*` (Python), `func Test*` (Go) as
  `test-intent`; others not assessed, named in `lookedFor`. Test: `tests.test.ts` (new). Done when:
  each language's fixture lists titles with lines; `tests` alone never fills `specSources.found` (design 3).
  Built: a scanner marks which lines start in code (not in a string, template string, comment or
  regular expression); a title is listed only from such a line, only when it is one plain string
  literal, and only when the whole file was followed to its end. A file that was not followed
  gives no title and is counted in `notRead`; so are test files in other languages.
  Test titles are read only when the repository has no OpenSpec corpus, so answers for an
  OpenSpec repository do not change and cost nothing more; then `tests` is not in `lookedFor`.
  Limits: 2,000 files, 512 KB a file, 24 MB and 400 ms a call. Measured against the TypeScript
  compiler: this repository 16,672 titles in 770 files, 0 wrong (2 missed of 16,674); installed
  packages 2,951 titles in 232 files, 0 wrong.
  Built for 6-9 together: one reader (`bounded-reader.ts`) that `adr.ts` also uses now, with a
  bounded cache of parsed files keyed by device, inode, size and times; `orient` and
  `search_specs` add `specItems` / `specItemsMatched` beside `adrItems`
  (`mcp-handlers/spec-items.ts`). End-to-end proof: `intent-sources.e2e.integration.test.ts`.
  Open: tool descriptions do not name `specItems` yet (10.1).

## 10. Text: tool descriptions

- [x] 10.1 Reword in `src/cli/commands/mcp.ts`: `prepare_spec_generation`, `prepare_spec_repair`,
  `get_mapping` (drop "llm / heuristic" and "Requires openlore generate"), `check_spec_drift`,
  `list_spec_domains`, `search_specs`, `get_spec`, `generate_change_proposal`, `generate_tests`,
  `get_test_coverage`, `get_handoff_briefing`, `sync_decisions`; names and schemas unchanged. Tests:
  `tool-contract.test.ts`, `doc-claim-sync.test.ts`, `extension.test.ts`. Done when: each says what
  happens with no spec source, or "OpenSpec-format" where it writes that format.
  Built: the 12 descriptions, each checked against the built tool in a repository with no spec
  source, one with only `docs/adr`, and one with only Spec Kit files. `search_specs` names
  `adrItems` and `specItems`; `orient` names `specSources` only (its budget allows no more). Every
  description is 800 characters or fewer. Measured standing tokens before and after: `navigation`
  3,745 to 3,755, `substrate` 5,401 to 5,435, `full` 27,761 to 27,844; no token budget is raised.
  Two byte ceilings in `mcp-presets.test.ts` are raised, each with its reason: the default payload
  20,900 to 21,050 B and the two spec composites 1,750 to 1,850 B.

## 11. Text: install, skills, docs, examples

- [x] 11.1 Install and first-run text: `src/cli/install/index.ts:814-827` (uninstall note),
  `src/cli/commands/orient.ts:115, 284`; the digest's spec line is `adopt-agent-context-interop` task
  1.2. Coordinate with hook-reliability 8.4, which edits the same block. Test: `install.test.ts`.
  Done when: no install text says a spec folder was created.
  Built: the uninstall note says install creates no `openspec/` folder; the last line of
  `openlore analyze` (shown by install) is `Index ready.`, not `Ready for generation!`. The two
  `orient.ts` texts are about `--proposal-only`, which fires only on an OpenSpec propose prompt,
  so they already name OpenSpec correctly and are unchanged.
- [x] 11.2 Skills: make OpenSpec steps conditional ("if the repo has an OpenSpec corpus") in
  `skills/{openlore-generate,openlore-repair,openlore-brainstorm,openlore-implement-story,openlore-write-tests}/SKILL.md`.
  Test: `skill-wrapper.test.ts`. Done when: no skill stops or fails when `openspec/` is absent.
  Built: `openlore-generate` works with no `openspec/` folder and no sibling spec;
  `openlore-repair` reads `spec-not-found` as a normal state; `openlore-brainstorm` names the
  proposal path the tool returns; `openlore-implement-story` reads `adrItems` and `specItems`;
  `openlore-write-tests` tags a test only when there is an OpenSpec corpus. The two plugin copies
  are byte-identical.
- [x] 11.3 Examples: `examples/spec-kit/` (`commands/orient.md`, `commands/drift.md`, `README.md`,
  `extension.yml`), `examples/gsd/`, `examples/bmad/`, `examples/opencode/plugins/` read specs through
  OpenLore, not `ls openspec/specs/`. Test: `src/cli/commands/docs-index.test.ts` (add the grep as a
  case). Done when: `grep -rn "ls .*openspec/specs" examples` is empty outside `openspec-cli/`, `openspec-analysis/`.
  Built: the Spec Kit, GSD and BMAD commands read `specSources`, `specItems` and the
  `no-spec-source` reason from the tool answers; none tells the user to run `openlore generate`.
  The grep is a test case with a check that the pattern is not vacuous.
  Open: no CLI command lists spec domains, so the OpenCode plugins still read `openspec/specs/`
  from disk (an absent folder gives an empty list, never a failure).
- [x] 11.4 Docs: new `docs/spec-sources.md` (detection table, limits); update `docs/configuration.md`
  (`openspecPath` optional, `adrPaths`), `docs/install.md` (no folder at first run, the one
  `.gitignore` line), `docs/mcp-tools.md`, `docs/drift-detection.md`, `docs/TROUBLESHOOTING.md:196`,
  `docs/agents/domain.md:14`, `README.md`. `docs/OPENSPEC-INTEGRATION.md` stays (curate-product-surface
  merges `OPENSPEC-FORMAT.md` into it); `plugin/` README only if PR #727 landed. Test:
  `src/doc-claim-sync.test.ts`. Done when: no doc says OpenSpec or `openlore generate` is required.
  Built: `docs/spec-sources.md` owns the detection table, the limits, the meaning of "no spec
  source found" and "not assessed", and the list of features that read OpenSpec only; the other
  pages link to it. `docs/viewer.md`, `examples/mistral-vibe/README.md` and the
  `openlore-execute-refactor` skill no longer say `openlore generate` is required.

## 12. Left (found while writing groups 10-11)

- [x] 12.1 A source without code anchors is not named in the anchor-only answers. Spec
  (`architecture` delta, scenario "A source without code anchors is not assessed for drift"): the
  answer says it was not assessed because the source has no code anchors. Today, in a repository
  whose only sources are Spec Kit, BMAD, ADR folders or Markdown requirements, these say
  `no spec source found (looked for: openspec)`: `openlore drift`, `check_spec_drift`, the API
  drift, `openlore doctor` (`Spec source: none`), `list_spec_domains`, `get_mapping`,
  `audit_spec_coverage`, `get_test_coverage`, `get_handoff_briefing`, `blast_radius`, and the
  "Spec index skipped" note of `analyze`. `SPEC_SOURCES_LOOKED_FOR` is `['openspec']`. Done when:
  each names the sources found and says `not assessed: source has no code anchors`.
  Built: `spec-sources/anchor-state.ts` (`anchorOnlyState`). An answer with no OpenSpec corpus
  reads Spec Kit, BMAD, the ADR folders and the Markdown requirements with their own bounded
  readers and says one of two states: `no spec source found (looked for: openspec, spec-kit, bmad,
  adr, markdown-requirements)` with reason `no-spec-source`, or `not assessed: source has no code
  anchors (found: …; looked for: …)` with reason `source-has-no-code-anchors` and
  `specSources: { found, lookedFor }`. A source with a file that was found and not read is named
  after `not fully read:`. Test titles are not read here: alone they are never a spec source.
  Every surface in the list above uses it; `verify_change` keeps `check_spec_drift` in
  `checksNotApplicable` for both states. `SPEC_SOURCES_LOOKED_FOR` stays `['openspec']` for the
  two answers that read OpenSpec and nothing else (decision sync, `generate_tests`). A domain
  filter of `get_mapping` that matches no spec of a corpus no longer says "no spec source".
  Measured on this repository: 188 ms the first call, 40 ms after (parsed-file cache).
  End-to-end proof: `anchor-only.e2e.integration.test.ts`.
- [x] 12.2 Text that still says to run `openlore generate` when there is no OpenSpec corpus:
  `openlore digest` (`digest-generator.ts`, `digest.ts`), `openlore verify` (`verify.ts`),
  `src/utils/errors.ts`, `src/utils/progress.ts`, `src/utils/shutdown.ts`,
  `spec-vector-index.ts` (empty spec folder), and the `search_unified` tool description
  ("a prior openlore generate run"). Done when: none names generation as a requirement.
  Built: each text says the command reads OpenSpec-format specs only. `shutdown.ts` keeps
  `Run: openlore generate` for an interrupted generation and says it resumes it; `errors.ts`
  keeps the retry advice of `generationFailed`, which is about a generation that was run. A test
  case in `docs-index.test.ts` reads the eight files, with a check that the pattern is not vacuous.
- [x] 12.3 `orient` advice: `nextSteps` and `suggestedTools` name `check_spec_drift` ("verify the
  code matches the spec") when the repository has no OpenSpec corpus, where the tool answers "not
  assessed". Done when: the step is given only when there is an OpenSpec corpus.
  Built: both are given only when the OpenSpec corpus has a spec file.
- [x] 12.4 `adrItems` and `specItems` are served by the `orient` and `search_specs` tools and by
  `openlore orient --json` only. The text output of `openlore orient` and the prompt-hook block do
  not show them. The proposal also names `blast_radius`, `verify_change` and `recall`; none of
  them serves these items (`verify_claim` lists a matching ADR as not governing). Decide: serve
  them there, or correct the proposal line.
  Decided and built: the text output of `openlore orient` shows the sources and the items, each
  with file and line, under a heading that says they are matched by words and not anchored to
  code. The prompt-hook block does not: it states only what an exact code anchor of the prompt
  resolves to (the anchor gate), it runs the lean lookup, and reading four sources there costs
  hook time. `blast_radius` and `verify_change` weigh a diff and `recall` returns anchored
  records, so a word-matched item has no place in them; they state the source state (12.1). The
  proposal line is corrected.
- [x] 12.5 `generate_tests` with no OpenSpec corpus returns `files: []` and a message, without
  `reason: "no-spec-source"`. The Pi tool descriptions of the spec tools do not say what happens
  with no OpenSpec corpus (only the `check_spec_drift` guideline was corrected).
  Built: `generate_tests` returns `reason: "no-spec-source"` and `lookedFor: ["openspec"]`; a
  corpus with no scenario keeps its message and has no reason. Seven Pi descriptions say what the
  tool answers with no OpenSpec corpus (the `all` surface stays inside its token budget). The
  OpenCode plugins read `openspec/specs/` from disk by design (11.3): their header now says that
  with no OpenSpec corpus they inject nothing, and where the other sources reach the agent.
  Found with it: the scenario parser dropped every scenario that had no `GIVEN` line, so
  `get_test_coverage` gave `totalScenarios: 0` for a spec with one `WHEN`/`THEN` scenario. `GIVEN`
  is now optional.
