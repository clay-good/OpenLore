# Changelog

All notable changes to OpenLore are documented here. This project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.11.2] - 2026-12-22

Security fixes for untrusted repositories. Upgrade before using OpenLore on repositories you do not trust.

### Security

- Fix [GHSA-f8qr-hvhc-wv25](https://github.com/clay-good/OpenLore/security/advisories/GHSA-f8qr-hvhc-wv25): OpenSpec version detection reads a confined JSON manifest instead of loading repository code. This protects spec generation, preparation, repair, and the public generation APIs.
- Disable repository-configured Git clean, smudge, and process filters. Git operations use raw content instead of executing these commands.
- Resolve Git and Gryph helpers outside the analyzed repository, and launch background consolidation only through OpenLore's own CLI build.
- Bound daemon descriptor reads to 64 KiB and refuse symlinks, directories, and special files before parsing JSON.

Thanks to @gistrec for reporting the OpenSpec version lookup vulnerability.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.11.1...v3.11.2


## [3.11.1] - 2026-12-21

Federation results are more accurate across repositories. OpenLore no longer marks peer repository files as stale in the home index, and call site details now show whether the called function is exported. Test files appear once in the results.

### Fixed

- Federation freshness checks no longer flag files from peer repositories as stale.
- Cross-repository call sites now report whether the producer is exported, and test files are listed once.

### Changed

- Updated production and development dependencies, including `web-tree-sitter` and `fast-check`.
- Updated GitHub Actions dependencies.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.11.0...v3.11.1

## [3.11.0] - 2026-12-15

**Security fixes for untrusted repositories: update before you use OpenLore in a repository you did
not write.** It fixes GHSA-jvvr-72fh-89gc at its cause. This release also gives more evidence about
a change (its owners, its call sites, the tables it uses), reads more spec sources, and has a
smaller product surface: one copy of each skill, fewer docs, a lean package, a short README. No
command, tool, preset, skill folder, or config key is removed or renamed.

### Added

- **`orient` says how the repository calls a function.** A function with 12 or more precisely
  resolved call sites has `callProfile`: the number of arguments, the option names written at the
  call, what is done with the result (awaited, returned, assigned, discarded), and how many calls
  are inside a `try`. Each is a count over the call sites that were read, with the sites that were
  not counted beside it, by reason. These are observed counts, not a rule. TypeScript, JavaScript
  and Python. The prompt-submitted hook prints one line of it when the block has room, and the
  profile is the first thing a `tokenBudget` cuts.
- **`blast_radius` names the call sites a changed parameter list breaks.** `signatureChanges` lists
  each changed function whose parameter list differs from the merge-base, with the list before and
  after, its `callProfile`, and the call sites whose argument count fit the old list and does not
  fit the new one. A site is a break only when both declarations state an exact count; an overload,
  a variadic, an optional or defaulted parameter, a Python decorator, a spread argument and
  JavaScript are `unchecked`, with the reason. See [MCP tools](docs/mcp-tools.md).
- **A Codex `apply_patch` is checked before it is written.** The before-edit hook reads the patch
  into the exact content it would write (add, update, delete, move, several files) and names an
  import that does not resolve. A patch that cannot be applied exactly gets no pending-edit finding
  for any of its files. Only exact, unique matches are read; an `@@` anchor line, a repeated block,
  CRLF and a file with no final newline are not assessed until Codex's own rules are recorded.
- **A mixed diff states how much of it is proven behavior-neutral.** `blast_radius`, `verify_change`,
  `select_tests` and `briefing_since` report `changeGranularity.provenNeutral`: the count of changed
  symbols whose text differs from the base while their normalized content hash is equal (comments or
  layout only), the count of files in which every difference is of that kind, and a sample of at
  most 20 symbols with the proof. `blast_radius` states the count in a caveat and the headline.
  `verify_change` carries one `info` item (check `proven_neutral`), which says "the diff is proven
  behavior-neutral" only when every file the diff names is such a file. The before-stop hook prints
  the item once per session. The count changes no seed and no selected test. A file kept whole adds
  nothing to the count and stays "not assessed". See `docs/structural-diff.md`.
- `openlore doctor` has a `Plugin wiring` check: it warns when the Claude Code plugin and the wiring
  from `openlore install` are both present, names the files, and gives the command that removes the
  CLI wiring (`openlore install --uninstall`).
- **A change names its declared owners.** `blast_radius` reads the repository's `CODEOWNERS` file
  (GitHub format) and reports, in `ownership`, the owners of the changed files and of the files
  that hold an affected caller. `verify_change` shows them as one `raiseTo` line. A changed hub in
  a file no rule covers is the advisory finding `unowned-critical-path`. Ownership is never
  inferred from authorship, nothing is sent anywhere, and no tool is added. A repository with no
  `CODEOWNERS` file, a GitLab or Bitbucket file, or a rule that cannot be read with certainty gives
  "not assessed", never a guessed owner.
- `blast_radius` and `verify_change` name the tables and columns that changed code reads or writes
  (`datastoreAccess`), for Prisma, TypeORM, Drizzle, SQLAlchemy and JPA. When a diff drops, renames
  or narrows a table or column, in a raw SQL migration or in a model, `verify_change` raises the
  advisory finding `migration-target-still-used` with the functions, files, lines and tests that
  still use it. SQL text in strings and dynamic names are not followed: they are counted in
  `datastoreNotAssessed`. See [datastore access](docs/cross-domain-impact.md#code-and-the-datastore).
- **`openlore doctor` separates an installed hook from a running one.** A new `Hook state` check
  lists, per client, each installed hook moment as seen to run or not seen. The hook run record now
  names the client of each run (`claude-code`, `codex`, `pi`). When an upgrade rewrote a Codex hook
  command and no run was seen since, the check says Codex must review the hook again. OpenLore
  never trusts a hook for you.
- **A generated client support table** in `docs/install.md` (`npm run docs:client-support`). Each
  client and moment is `live` (a saved run of the real client shows the model received the text),
  `replayed` (a test with the documented payload) or `not supported`. A test fails when the table
  or the README claim differs from the generated one.

### Changed

- **One core for every client.** The action (`fix`, `decide` or `raise`) and the proof of a finding
  are now decided in one shared module, not in the hook. The `verify_change` tool gives them on each
  item (`stated`), so an MCP client with no hook gets what the stop hook gives. A test runs the check
  through the tool and the hook and fails when the two differ.
- **MCP server instructions on every preset.** They are generated from the tools the preset
  exposes, name no tool it lacks, are at most 1,000 characters, and are counted in the
  standing-context budget. They say what the surface holds, not when to call a tool.
- **Default tool descriptions lead with what the tool returns.** `orient` no longer says "START
  HERE" or "call this before any other tool".
- `openlore --help` no longer lists `hook`, `statusline`, `check-edit`, `panic-check`, and
  `panic-level`. A harness runs them, not a person. They still run and still answer
  `openlore <name> --help`; see "Harness plumbing" in `docs/cli-reference.md`. `status`, `mapping`,
  and `handoff` now show under a job group, not under "Other".
- `README.md` has 7 sections in 120 lines or fewer. The comparison table and the opt-in rules moved
  to `docs/PHILOSOPHY.md`.
- The npm package lists its example folders by name and ships no test file. It is about 740 KB
  smaller unpacked.
- The refactor, brainstorm, and analyze skills name the MCP preset their tools need.
- **`openlore doctor --json` now exits 1 when a check fails**, the same as `openlore doctor`. Before,
  it always exited 0, so a script could not use the exit code. A script that relied on exit 0 must
  now read the report or accept exit 1. The JSON on stdout did not change.
- `openlore doctor --json --fix` now says on stderr that `--fix` is not applied with `--json`, and
  exits 1. Before, it ignored `--fix` without a message. It still prints the report and changes
  nothing.
- **The text says OpenSpec is optional.** A new page, `docs/spec-sources.md`, states the six
  sources OpenLore reads (OpenSpec, Spec Kit, BMAD, ADR folders, plain requirements, test titles),
  the exact limits, what "no spec source found" means, and the features that still read OpenSpec
  only. 12 tool descriptions say "OpenSpec-format" and what the tool answers with no OpenSpec
  corpus; `search_specs` names `adrItems` and `specItems`. No tool name, schema or answer changes.
  The generate, repair, brainstorm, implement-story and write-tests skills do not stop when there
  is no `openspec/` folder. The Spec Kit, GSD and BMAD examples ask OpenLore what it found; none
  lists `openspec/specs/` or tells the user to run `openlore generate`.
- The last line of `openlore analyze` is `Index ready.` (was `Ready for generation!`). The
  uninstall note says install creates no `openspec/` folder. A proposal from
  `generate_change_proposal` with no matching spec domain says so, and no longer says to run
  `openlore generate`.
- **A spec source with no code anchor is named, not called "none".** In a repository whose only
  sources are Spec Kit, BMAD, ADR folders or Markdown requirements, the answers that need a code
  anchor say `not assessed: source has no code anchors (found: …; looked for: …)`, with
  `reason: "source-has-no-code-anchors"` and `specSources: { found, lookedFor }`: `openlore drift`,
  `check_spec_drift`, the API drift, `openlore doctor`, `list_spec_domains`, `get_mapping`,
  `audit_spec_coverage`, `get_test_coverage`, `get_handoff_briefing`, the drift part of
  `blast_radius` and `verify_change`, and the "Spec index skipped" note of `openlore analyze`.
  Before, they said `no spec source found (looked for: openspec)`. With no source at all they
  still say `no spec source found`, and `lookedFor` now names the five sources that were read
  (was `openspec` only). A caller that tests `reason === "no-spec-source"` must also accept the
  new reason. Exit codes do not change.
- `orient` gives the `check_spec_drift` step in `nextSteps` and `suggestedTools` only when the
  repository has an OpenSpec corpus.
- The text output of `openlore orient` shows the spec sources found and the ADR and spec items
  (`adrItems`, `specItems`), each with its file and line. The prompt-hook block, `blast_radius`,
  `verify_change` and `recall` do not serve these items, by design; `docs/spec-sources.md` says why.
- `generate_tests` with no OpenSpec corpus returns `reason: "no-spec-source"` and
  `lookedFor: ["openspec"]` beside `files: []`. The Pi descriptions of the spec tools say what each
  answers with no OpenSpec corpus.
- `openlore digest`, `openlore verify`, the empty-spec-folder note and the `search_unified`
  description no longer say to run `openlore generate`.
- **The README no longer says a client "gets" a moment without proof.** No saved live run is in
  the repository yet, so no client and moment is listed as supported: Claude Code, Codex and Pi
  are listed as replay-tested. This is a change of claim, not of behavior.
- The hook run record is read with every field checked, at most its last 2 MB, and never through a
  link. A line with an unknown moment is dropped, so `openlore status` no longer shows one.

### Removed

Each line names the replacement.

- 8 loose files at the root of `skills/`, which Pi offered to the agent as skills:
  `openlore-analyze-codebase.md`, `openlore-execute-refactor.md`, `openlore-plan-refactor.md` (use
  the folder skill of the same name), `openlore-implement-feature.md` (use `openlore-implement-story`;
  Cline keeps `examples/cline-workflows/openlore-implement-feature.md`), `claude-openlore.md` (use
  `openlore-generate`, installed by `openlore setup --tools claude`), `openspec-skill.md` (use the
  OpenSpec CLI's own instructions), `story-to-change.md` (use `openlore-brainstorm`), and
  `spec-workflow-protocol.md` (its rules are in `openlore-generate` and `openlore-repair`).
- The skill copies under `examples/opencode-skills/` and `examples/mistral-vibe/skills/`. The same
  files are at `skills/<name>/SKILL.md`; `openlore setup --tools opencode` or `--tools vibe` installs
  them. A script that read the old path must read the new one.
- `examples/drift-demo/`, `examples/drift-test/`, `examples/openspec-analysis/`, and
  `examples/openspec-cli/`. Run `openlore analyze`, `openlore generate`, or `openlore drift` on your
  own repository; see `docs/drift-detection.md`.
- `docs/languages.md` (use `docs/language-support.md`), `docs/agentic-workflows.md` (use
  `docs/agentic-workflows/README.md`), `docs/OPENSPEC-FORMAT.md` (use
  `docs/OPENSPEC-INTEGRATION.md`), `docs/pipeline.md` (use `docs/ARCHITECTURE.md`),
  `docs/AGENT-ADOPTION.md` (a finished roadmap; this file is the record), and
  `docs/specs/generation-repair/` (use `openspec/specs/mcp-spec-workflow-composites/spec.md`).

### Fixed

- `get_file_dependencies` returned no import and no importer for every Go file. Go imports are now in
  the file dependency graph: an import resolves through the repository's `go.mod` files to the files
  that declare the names the importer uses. `find_dead_code` uses the same evidence, so a Go function
  that another package names is no longer a candidate. Run `openlore analyze --reanalyze` once; until
  then the answer says that the index predates Go imports. (#961)
- An empty list from `get_file_dependencies` now says why it is empty: `declaredImports` (only
  packages), `packageImportedBy` (Go: the package is imported, but no name of this file is used), or
  `importsNotAssessed` (for example, a language whose imports are not read). (#961)
- `get_test_coverage` and `generate_tests` now count a scenario that has a `WHEN` and a `THEN` and
  no `GIVEN`. Before, such a scenario was skipped, so a spec whose scenarios had no `GIVEN` line
  gave `totalScenarios: 0`. `GIVEN` is optional in OpenSpec. The coverage percent of a corpus with
  such scenarios changes, because more scenarios are counted.
- `openlore features` pointed "Blast-radius blocking" at a docs page that does not exist. It now
  points at `docs/configuration.md`. A new test checks every relative link in the README, `docs/`,
  `examples/` READMEs, and `skills/`.
- A global `-q`/`--quiet` now stays in effect for the whole run of `blast-radius`, `handoff`,
  `search`, `review`, `enforce` and 12 other commands. Before, these commands turned quiet mode off
  after their first step.
- The `Successfully validated directory` notice is a debug message now (shown with `-v`), not a
  line on stdout for each tool call.
- `openlore decisions --sync` and the MCP tools `check_spec_drift` and `sync_decisions` no longer
  say to run `openlore init` when `.openlore/config.json` exists but cannot be read. They name the
  file and say to correct it.

### Security

Hardening for untrusted repositories, from a second review pass.

- **Every file write now goes through one confined module** (GHSA-jvvr-72fh-89gc). A repository that
  committed `.openlore/session-ledger/tokens` as a symbolic link made `orient` and `recall` write a
  token in the linked folder and delete its old `.json` files. The cause was the same as in the
  earlier link reports: each writer had to remember the check. Now the functions that write, rename,
  copy or delete need the repository root and refuse a path that a link leads out of it, and a test
  fails when shipped code writes in any other way. The move also closed the same gap in the vector
  indexes, `manifest emit`, and a link that goes through a second linked folder with `..`. A link
  that stays in the repository still works, but not one that leads into `.git`.
- **The viewer's source endpoint serves source files only.** `/api/skeleton` now reads a file only
  when the analysis lists it, and never a link or a file under `.openlore/` or `.git/`. Before, it could read
  OpenLore's own state files, which hold the session tokens.
- **More writes stay inside the repository.** A committed symbolic link no longer redirects the
  verification report, the generation stage cache, the interrupt state file, the files from
  `analyze --ai-configs`, or the temp files of the dependency graph, the keyword corpus and the
  control-flow spill.
- **Git starts no program the repository configured for signatures.** `log.showSignature` is turned
  off on every git call, so `git log` and `git show` do not start the repository's `gpg.program`.
- **The Pi extension runs its own CLI.** "Run openlore analyze now?" no longer starts `openlore` or
  `npx openlore` by name, which the project directory could resolve to its own program.
- `certify_merge` refuses a ref that git would read as an option.
- Hook input on `orient`, `panic-check` and the status line has the 8 MiB limit the other hooks have.
- A build-progress record with an inherited object key as its phase is refused.
- **A file written to be slow no longer stalls an analysis.** A 200-byte line of nested template
  literals hung `analyze`, the hooks and the MCP server; a long line of `\'` or of key headers did
  the same more slowly. The datastore scan, the call profile, the requirement reader, the owner
  count and the migration comparison had inputs whose cost grew with the square of their size. Each
  now has a work limit in proportion to the file, and says so when it stops there.
- **A link to a device, or a FIFO, does not hang a command or a hook.** The config, the ignore
  files, the manifests, `.mcp.json` and OpenLore's own state files are read only when they are
  regular files of a bounded size.
- **A comment that can hold code that runs is not "behavior-neutral".** Python ends a comment at a
  lone carriage return, Java reads `\u000a` before comments are, PHP ends a line comment at `?>`,
  and C joins the next line to a comment after a backslash. `blast_radius` and `verify_change`
  could call such an edit proven neutral.
- **A SQL migration says what it did not read.** `GO` batches are read. A second statement with no
  semicolon before it, `CREATE OR REPLACE TABLE`, a MySQL executable comment, a string that never
  closes or whose end depends on the database, a second action in one Oracle `ALTER TABLE`, and a
  statement past the token cap are counted as not assessed.
- The text of a private key that was cut is redacted, a proof line is redacted before it is cut, a
  symbol name that reads as an instruction is withheld, a long list of unread spec files is counted
  and not listed, and a hook run dated in the future is not counted.

### Accuracy

- **More comments that tools or the run time read count as code**, so an edit to one is a change and
  is never dropped as "comments only" by `blast_radius`, `select_tests`, `briefing_since` or
  `verify_change`: Rust doc comments (a `#[doc]` attribute and a doctest), PHP docblocks (read by
  reflection), JSDoc type tags in JavaScript files, every comment of a Go file that imports `"C"`
  (the cgo preamble), license and copyright headers, generated-file markers, `/*#__PURE__*/`,
  `# noqa` and `# type: ignore` after other comment text, and more lint, format and coverage
  directives. The list is closed; a directive that is not on it is still read as a comment.
- Kotlin, Scala and Swift: a line break inside an expression is hashed, because it can end the
  statement (`return a` then `+ b` on the next line returns `a` in Kotlin). Re-wrapping an
  expression in these languages is now a change; re-indenting is not.

## [3.10.1] - 2026-12-13

A security fix for untrusted repositories, and accuracy fixes found by a new CI accuracy gate. No
breaking changes.

### Security

- **The federation registry and other `.openlore/` state stay inside the repository.** A committed
  symlink at `.openlore/federation.json.tmp` or at `.openlore/` no longer lets `openlore federation
  add`/`remove` or the MCP `federation_status` tool overwrite a file outside the repository, such as
  a shell startup file (GHSA-5fc9-5fxh-894h, reported by @stilwel, with impact analysis by
  @Dominic-Pi-Sunyer). The registry read, the panic-state file and lock, and the build-progress
  record are confined the same way. (#926)

### Accuracy

- CI now checks answers against the TypeScript compiler, Python's `ast`, and a 24-edit replay. (#927)
- Fixes for the gaps that gate found: a call to the repository's own `parse`, `log` and other
  builtin-named functions now gets its edge; Python `import … as` aliases resolve; and renaming a
  private export with every caller updated no longer holds the stop hook or raises a
  missing-assertion finding. (#928)

## [3.10.0] - 2026-12-12

Security fixes for untrusted repositories, and more exact answers about what code is used and what
a change breaks. No breaking changes.

### Security

- **Hook paths stay inside the repository.** A repository's own `core.hooksPath` that names a file
  outside it no longer lets a hook uninstall rewrite that file (GHSA-mrjc-3vg8-4c9g, reported by
  @nicholaswilliamsons09). (#921)
- **No writes through committed symlinks.** A symlink under `.openlore/` or at `.gitignore` can no
  longer send the index, an import, the session ledgers, an impact certificate, or a `.gitignore`
  line outside the repository. (#922)
- **The git directory must be the checkout's own.** A `.git` pointer file or `commondir` file can no
  longer send an installed hook or the footprint board into another repository. (#923)
- The hooks-path guard strips trailing separators in linear time. (#918)
- Git hardening flags now apply after a leading global option. (#856)

### Accuracy

- `find_dead_code` and the safe-to-change lists no longer call used code dead: a name used
  elsewhere, a Next.js convention, or a call outside a named function now counts. (#846–#849, #851)
- The public-surface check compares more of a signature: `async`, type parameters, aliased exports,
  Python `*` and `/`, overloads, interface and abstract members, and in-place export changes.
  (#898, #901–#905, #914, #916, #920)
- The analyzer extracts more declarations: properties as accessors (C#, Swift, Kotlin), getters and
  setters, C++ templates, non-identifier names, and Unicode identifiers. (#899, #908, #910–#912, #919)
- A folder skipped by name is still indexed for the source git tracks in it. (#853)
- Client calls and signatures are read from the syntax tree. (#874)
- A filesystem clock ahead of the system clock no longer mislabels a clean file. (#872)

### Fixes

- The stop hook is quiet and fast, and hands back only an open break. (#852)
- The MCP server answers every call before it exits on stdin EOF. (#907)
- `analyze` re-binds the index to the current commit when it skips work. (#906)
- `drift` treats a spec-less repository as supported, not as a failed check. (#896)
- The OpenAI default model moves to `gpt-6-luna` before `gpt-4o` shuts down. (#886)
- Clearer errors for an oversized artifact and a blocked generation publish. (#858, #865)
- A session record is never written without its lock. (#867, #870)
- `certify_service_contract` reports a `confidenceBoundary`. (#850)
- Every path that creates a config records the autopilot default. (#897)
- Faster: vector search on large tables (HNSW), provenance git calls, the Pulumi scan, and
  identifier renames. (#855, #857, #900, #909)

## [3.9.0] - 2026-11-29

Your agent now gets short, exact facts when it needs them, and much less standing text every turn.
No breaking changes.

### Highlights

- **First-read briefing.** The first read or edit of a file says who calls it, which decisions
  govern it, and which tests check it. Turn off with `hooks.after-read: false`. (#827)
- **Session catch-up.** A new session starts with what changed since the last one. (#829)
- **Hand-back at stop.** New breaks in the diff (pasted secrets, import cycles, broken exports) go
  back to the agent before it stops. (#830)
- **Log line to code.** A printed error line is traced to the code that prints it. (#832)
- **Calls across languages.** Rust called from TypeScript or Python (napi-rs, wasm-bindgen, pyo3)
  now has callers in the graph. (#835, #836)
- **Less context.** Standing agent instructions drop from about 13 KB to a few lines. (#822, #823)

### Fixes

- Recovers on its own after a killed process: no stuck locks or half-built index. (#816, #818)
- No out-of-memory crash in `search_code` on very large repos; faster watcher. (#817, #824)
- `get_function_body`, `doctor`, `status`, and MCP errors now report the truth. (#813, #814, #834)
- On Windows, parallel hooks no longer lose session state. (#837, #839)
- New: `openlore analyze --directory <path>`. (#812)

## [3.8.0] - 2026-11-22

OpenLore now tells an agent whether a test actually checks a function, not only whether it reaches
it. This release also fixes moved spec folders and a Windows console window. No breaking changes.

### Highlights

- **Test evidence.** Each test linked to a function now says how: `asserts-on` (an assertion uses
  the function's result), `exercises` (the test calls it), or `reaches` (only through other code).
  `verify_claim` has a new `tested` kind that confirms only with an asserting test and cites the
  file, test and line. `select_tests`, `blast_radius` and `verify_change` show the evidence, and a
  changed function with no asserting test gets an advisory finding. Works for Vitest, Jest, Node
  assert, Chai, pytest, unittest, Go testing and testify. (#799)

### Fixes

- A spec folder set with `openspecPath` is now used everywhere, not only in some commands:
  `change-status`, `doctor`, `digest`, `view`, the Pi spec index, and more. (#798)
- On Windows, the background index repair no longer opens an empty console window. (#797)
- A config read error now goes to stderr, so `--json` output stays valid. (#798)

### Dependencies

- `web-tree-sitter` 0.27.2 and other minor and patch updates. (#793, #794, #795, #796)

## [3.7.0] - 2026-11-15

OpenLore now ships as a Claude Code plugin, and most of this release makes its answers to agents
more accurate. Test selection finds more of the tests a change breaks, `blast_radius` reports less
noise, and the prompt hook only speaks when you name code. Your existing configuration keeps
working as it is.

### Highlights

- **Claude Code plugin.** Run `claude plugin marketplace add clay-good/OpenLore`, then
  `claude plugin install openlore@openlore`. It sets up the MCP server and the hooks with no global
  npm install and no config. (#727)
- **Better test selection.** `select_tests` now finds tests that load their module with a dynamic
  import, guard tests that read a source file by its path, tests for a function you just added, and
  tests that import a class or an object. Replayed over the last 20 commits, it found 98% of the
  tests each change had to edit, up from 84%. The high-confidence part alone, about 22 files on
  average, found 79%. (#776, #781, #782, #783, #786)
- **`blast_radius` lists every test file to run**, not only the first 15 tests. (#775)
- **`npm run bench:select-tests`** replays recent commits and reports how well test selection did,
  per confidence tier. (#780, #785)
- **The prompt hook only briefs code you name exactly**: a backticked name, a file path, or an
  identifier. A prose prompt gets no briefing. (#758, #760)
- **`openlore install --scope user` also sets up the edit and stop hooks**, and they only run in
  projects that use OpenLore. (#762)
- **Spec frameworks are optional.** A repository without specs gets a plain "no spec source" answer
  instead of an error or a 0% score. `openspecPath` is optional, and `adrPaths` is a new setting.
  (#751, #753, #754, #756)
- **Per-lane file rules** (`filePolicies`) can keep a path out of indexing, watching or embeddings
  separately, with a guided `openlore configure` workflow. (#720)
- **The before-stop receipt names breaking changes** to exported functions and to OpenAPI,
  protobuf and GraphQL contracts. (#749)

### Behavior changes

- `openlore init` and `openlore install` no longer create an empty `openspec/` folder, and the
  `.gitignore` entry is just `.openlore/`. (#751)
- Corpus-integrity findings are advisory by default. To keep them blocking, list them in
  `enforcement.policy` in `.openlore/config.json`. (#747)
- Hook time limits are shorter and measured: before-edit stops after 3 s (was 8 s). Each finding
  is shown once per session, and hooks stay silent when something inside them fails. (#733, #736–#743)
- `openlore doctor --json` calls the spec check `Spec source` (was `OpenSpec directory`). (#753)

### Fixes

- `blast_radius`: an empty `**Domains**:` line in an ADR is no longer read as a domain named
  `## Context` (#787). ADRs that only mention a touched area are summarized in one line (#788). The
  change you are checking is no longer reported as a stale index (#789).
- Spec text is labeled reviewed only when it is, and spec paths follow `openspecPath`. (#771, #773)
- The file watcher honors `.openlore-ignore` and `excludePatterns`, and picks up edits to ignore
  files. (#766)
- The hooks, the status line and Pi use one rule to find the project root. (#768, #723)
- Call graph: JavaScript files are labeled JavaScript (#764); Java and C# calls through a field use
  the field's type (#765); TypeScript files with `import()` types or `using` parse cleanly (#759);
  `new C()` and Python `C()` reach the constructor, and `super.m()` is no longer matched to every
  method named `m` (#724).
- OpenAPI enum changes show their values instead of escaped JSON. (#767)
- Every MCP tool input has a description. (#769)
- Hooks: a failed run records why (#778), and a `try/catch` moved to another file is no longer
  reported as a new swallowed error (#777).
- `find_dead_code` no longer rates package entry points, functions called from module scope,
  closures, or code in languages without import data as certainly dead. (#724)
- `orient` and `search_code` no longer claim coverage over content they could not read. (#725)
- GraphQL schemas in a monorepo are graded per project. (#726)
- `openlore change-status` no longer fails in a repository with no open changes, and a fresh
  install no longer leaves its own index stale. (#724)

## [3.6.0] - 2026-11-09

**The graph learns your service contracts, and the agent loop leaves receipts.**

OpenLore now reads your service contracts — OpenAPI, protobuf, and GraphQL — into the same call
graph as your code, binds handlers and generated clients to the operations they serve and call, and
grades a contract change against its real consumers, including those in sibling repositories. The
agent loop gained receipts that arrive when you can act on them, a session ledger, cross-worktree
coordination, and new verifiable claim kinds. Infrastructure definitions are bound to the code they
run, and onboarding keeps the index current in the background. Everything is additive and behind
existing or opt-in presets; the default tool surface and your configuration are unchanged.

### The service-contract graph

- **`certify_service_contract`** grades an OpenAPI 3.x / Swagger 2.0, protobuf (proto3), or GraphQL
  change against the code: two-way parity with the indexed handlers, a closed-table
  breaking/dangerous verdict per changed element, each joined to the in-repo clients it breaks and
  the tests that reach them, and a suggested version bump withheld when compatibility cannot be
  proven. (#639, #659, #687, #688)
- **Declared operations, messages, and named schemas are graph nodes**, bound to the handler that
  serves each (`implements_endpoint`) and the function that calls it (`consumes_endpoint`), so
  `orient`, `analyze_impact`, and `get_subgraph` cross the API boundary. Matching is literal — an
  ambiguous address binds nothing and says so. (#660, #682, #687, #688)
- **A generated client is bound to the operations it calls** by `operationId`, read from a header
  that names its source spec — never a name match alone. (#680)
- **Consumers in sibling repositories are censused** with `--federation`, so a breaking verdict is
  not read as safe just because this repository has no caller. (#681)
- **`orient` names the contract of a handler in scope** — operation, spec `file:line`, required
  parameters and body — unasked, and **`blast_radius` briefs a spec-only diff** on the elements it
  declares and who serves and consumes them. (#655, #679)
- **A literal request body missing a required property is reported** and carried in `verify_change`.
  (#656, #658)

### The agent loop leaves receipts

- **Loop hooks push OpenLore's receipts at the moments a harness offers** — after an edit, after a
  compaction, before stopping, at sub-agent start, and before a write — in Claude Code, Codex, and
  Pi. (#637, #649, #650, #651, #652, #654)
- **A session ledger** names the symbol that changed under you, tells a background change from your
  own edit, tracks declared operations and resources like code symbols, and counts how the session's
  symbols changed. (#636, #657, #661)
- **Weakened checks, invented references, and hand-edited generated files are reported** on a diff —
  deleted or skipped tests and relaxed gates, an import or package that does not exist, an edit a
  regenerate will overwrite. (#629, #632, #634)
- **`get_handoff_briefing`** states the in-flight change so a compaction or a new session does not
  lose it, and **lease tokens** let any process ask `verify_claim` whether what it was served still
  holds. (#638, #644)
- **`verify_claim` gains `endpoint-implemented`, `endpoint-consumed`, `decision-governed`, and
  `lease-current`**, and answers `unverifiable` (naming the disagreement) rather than a confident
  "no". (#642)

### Infrastructure bound to the code it runs

- **Function resources are bound to their handlers** (`deploys_symbol`) across Terraform,
  CloudFormation/SAM, and Serverless, and **`orient` names the infrastructure a deployed handler
  depends on** — the resource that runs it and the sites that set each variable it reads. Serverless
  Framework joins the supported ecosystems (13 in all). (#640, #645, #662)

### Coordination across worktrees

- **A shared footprint board** across every worktree of a clone shows who is about to write which
  symbols, with hazard-typed conflicts and duplicate-intent detection; **peer-change notices** fire
  when another agent touches what you read; and `plan_parallel_work` can plan against the live agents
  on the board. (#641, #646, #647, #648)
- **Verification records expire on the same evidence as board entries:** a merged or deleted branch,
  a removed worktree, or 30 minutes without being re-proven; `fleet_status` reports an ended record
  as a count with its reason, never as a live verdict. (#698)

### Onboarding and the background

- **OpenLore sets itself up and stays current** in the background: a cold start builds the index, a
  stale one repairs itself (judged by content, not file mtimes), and the first touch is disclosed
  once rather than read as a broken install. (#630, #631)
- **An OpenSpec `propose` prompt is grounded in repository structure** before drafting, and Claude
  Code gets a **color-coded OpenLore status line**. (#622, #623)
- **Local semantic vectors build 8–10x faster.** (#633)

### Breaking and behavior changes

- **Minimum Node.js is now 22.22** (`^22.22.0 || >=23.5.0`), matching the file watcher's floor
  (chokidar 6); 22.19–22.21 exits with code 78 and asks you to upgrade. (#620)
- **The Pi repository digest is on-demand.** The Pi extension no longer appends the architecture
  digest to every turn; call `openlore_orient` when you have a task, or set
  `"pi": { "contextMode": "full" }` to restore the previous every-turn injection. (#623)
- **Removed** the OpenSpec plugin manifest (`plugin-manifest`); the host side was never built. (#692)

### Fixed

- A failed command prints one legible line, not a V8 stack trace; `install` preserves an
  `mcpServers.openlore` entry it did not write, no longer edits your pre-commit hook, and describes a
  refusal by its cause. (#671, #695)
- Rust tests are detected from their attributes (`#[test]`, `#[tokio::test]`, …), and `orient` never
  offers a test function as an insertion point or prescribes a tool the wired preset does not expose.
  (#674)
- A watcher save no longer drops the projected contract and deploy edges, one unreadable manifest no
  longer erases the whole infrastructure graph, and an infrastructure declaration is never served as
  code (a hub, an entry point, or a term in the fan-in/fan-out averages).
- Over-budget answers keep a fair share of every list and no longer overwrite a tool's own
  disclosure. (#663)
- Large composite literals extract in linear time, so a generated `.pb.go` no longer stalls
  `analyze`. (#708)
- `analyze`'s console output is bounded and no longer leaks library warnings. (#700)
- `certify_provenance`'s in-toto envelope is validated against the Statement v1 shape, with its
  structural-only scope stated plainly. (#707)
- A Pi daemon left by an older version recovers, and the vocabulary cache is keyed on its content.
  (#621, #653)

The new contract-graph, verification, and coordination capabilities ship behind opt-in presets
(`full`, `verify`, `coordination`, `federation`); the default tool surface is unchanged. The index
schema version is now 17, so the first run after upgrading rebuilds the graph in the background. The
only compatibility change is the raised Node.js floor noted above.


## [3.5.0] - 2026-10-25

**The index heals itself, and every change comes with a receipt.**

- **An always-on, self-healing index.** A call-graph index that is stale, empty, reset by a
  version upgrade, truncated, or otherwise unservable now rebuilds itself automatically in the
  background — on a new or upgraded install, a new or an old repo, and across every surface:
  the Claude Code hooks, the MCP server, and the Pi `serve` daemon. Agents are served accurate
  structure instead of silently falling back to grep, with no manual `openlore analyze`. This
  closes a family of "detected but never repaired" gaps where the problem was disclosed every
  turn but never fixed. (#616, #614, #609, #600)
- **`verify_change`** — one actionable receipt for a working-tree diff, composing blast radius,
  the tests to run, and spec drift into a single verdict. (#605)
- **`certify_provenance`** — a reproducible, content-addressed, in-toto-attachable record of what
  a change did *semantically*, not just which bytes moved. (#608)
- **`certify_merge`** — a semantic merge-conflict certificate: what a merge actually changes,
  beyond a textual three-way. (#610)
- **`fleet_status`** — drift-aware verification memory across a fleet of repositories, completing
  the coordination arc. (#611)
- **Precision-order soundness calibration** for the call graph — a monotone-refinement checker and
  builder resolution toggles that keep structural conclusions an honest lower bound. (#604)
- **Docs:** the README is rewritten shorter and evergreen, and the documentation set curated. (#615)
- Internal hardening: backlog and roadmap consolidation, end-to-end tests for the new tools on real
  graphs, a `certify_merge` performance pass, and routine dependency updates.

The new verification and coordination tools (`verify_change`, `certify_provenance`,
`certify_merge`, `fleet_status`) ship in the opt-in `verify` / `coordination` presets. No breaking
changes.

## [3.4.0] - 2026-10-18

**Memories now speak up when they matter, and check their own facts.**

- **Memories come to you.** `remember` takes an optional `trigger` (`fileGlob`, `symbolPattern`,
  `specDomain`, or `withinHops`) and `pinned: true`. Matching notes are pushed into `orient`,
  `blast_radius`, and `working_set_context`, and into the prompt-hook and Pi injection blocks, each
  with the predicate that fired. A note like "every handler under `src/routes/` validates input"
  now reaches the agent working there without anyone asking for it. (#585, #586)
- **Memories that stay true, or say they are not.** An anchor can name a `span`, exact text inside
  a function, so an edit elsewhere in a 200-line function no longer drifts a note about one line.
  A note can rest on `claims` in `verify_claim`'s grammar; `recall` checks them again and moves a
  note whose claim is now false to `evidenceRefuted`. A lost or ambiguous anchor is a
  `memory-anchor-lost` finding that `openlore enforce` can gate on. (#589, #591)
- **Messages are hops, not dead ends.** A tagged send such as `send({ type: "restart" })` is paired
  with the `switch` case or `if` that handles it, so `find_path`, `analyze_impact`, `blast_radius`,
  and `orient` follow client/server, IPC, and Redux-style flows. A send with no handler becomes a
  disclosed boundary. `trace_execution_path`, `orient`, `blast_radius`, and `select_tests` now
  label every hop that a synthesized edge realizes. (#580, #581)
- **Catch new calls into deprecated code.** OpenLore reads the standard `@deprecated` and Go
  `Deprecated:` markers, and `structural_diff` lists the calls a diff adds into them. TS/JS
  functions also keep their JSDoc text now: 505 of 505 documented handlers, up from 215. (#592, #593)
- **See which way complexity is going.** `get_health_map` labels each hotspot `rising`, `falling`,
  `flat`, or `mixed` from its git history, and a rising hotspot is an advisory `declining-health`
  finding. Shallow history is withheld, not guessed. (#594)
- **Smoother install and upgrade.** One-shot `orient` (the agent hooks, a new worktree) builds a
  missing index in the background. `openlore update` handles npm-global installs under Homebrew and
  checks the version on PATH after an upgrade, Homebrew installs survive `brew upgrade`, and
  `doctor` gains an install-health check. User-wide defaults in `~/.openlore/config.json` are shared
  by the CLI, MCP, and Pi, and Pi no longer opens a configuration dialog at startup. (#570, #572–#576)

Also hardened git, MCP, commit gates, and path confinement from a two-round audit, including a code
execution path through partial-clone fetches and a `trace_execution_path` call that could freeze
the server (#579). Analysis no longer stalls on binary files named like source (#583), TypeScript
abstract classes are recognized (#582), `analyze` forwards SIGTERM to its re-exec child (#584), and
`enforce` no longer renames a torn decision store (#590). Applied routine dependency updates.

**Upgrade:** `npm i -g openlore@3.4.0` — or `openlore update`. The index schema changed, so the
next `openlore analyze` rebuilds the index once.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.3.1...v3.4.0

## [3.3.1] - 2026-10-10

**Kotlin files now show up on the map.**

- **Kotlin joins the file graph.** OpenLore now reads the package, imports, and package-level
  declarations of `.kt` and `.kts` files. Before, a Kotlin file had no imports, no exports, and no
  import edges. Imports resolve by declared package, not by directory, and Kotlin and Java files
  resolve each other. A wildcard import reaches only the files whose names the importer uses; a
  name declared in two files reaches nothing and is counted as ambiguous, never guessed. Exports
  follow visibility: public is listed, `internal` is tagged, `private` is left out. (#546)
- **An unreadable index says so.** When the index exists but cannot be served, MCP tools now
  diagnose the cause instead of reporting that no analysis was found.

Also cleared dependency advisories in `proxy-addr`, `sharp`, `source-map-js`, `fast-uri`,
`brace-expansion`, and `braces`, and applied routine dependency updates.

**Upgrade:** `npm i -g openlore@3.3.1` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.3.0...v3.3.1

## [3.3.0] - 2026-09-20

**The map now checks the weather before giving directions.**

- **Search with its confidence showing.** Retrieval-backed answers say whether the evidence is
  `covered`, `weak`, or `uncovered`. An uncovered search no longer presents a ranked list as an
  answer; weak insertion-point matches no longer come with editing advice. When the index trails
  your working tree, `search_code` and `locate_symbol_span` can use bounded, freshly read symbols,
  including ones added since the last index build.
- **Ask what the index is actually serving.** `openlore status` reports the retrieval mode, build
  time, and staleness. `doctor` distinguishes a healthy embedding endpoint from an index with no
  vectors, while index reuse checks the capability it really has. Lock contention now names the
  holder and exits with an error instead of quietly producing a keyword index.
- **Connect specs to evidence.** Audits can trace scenarios to reachable tests and flag scenarios
  without an observable outcome. A reachable test is evidence of a path, not a claim that every
  assertion has been proved.
- **Keep change analysis close to the edit.** Change-oriented tools seed from the symbols that
  actually changed, so edits in a busy file do not make every neighbor look relevant. `doctor`
  also names oversized analysis corpora before a build, and fingerprint budget reports name the
  paths that consumed the budget.
- **Give Pi a useful first glance.** Its footer shows whether OpenLore is ready, building, or
  degraded. Pi now starts with the lean tool set; `openlore_activate_tools` opens other groups on
  demand. To keep every tool active from the start, set `"pi": { "toolSurface": "all" }` in
  `.openlore/config.json`.
- **Make governance practical.** `openlore decisions record` lets CLI-only setups record decisions.
  Public-surface checks can accept an intentional break with a justification and distinguish
  changes used by indexed consumers from those with no indexed consumer.

Also fixed npm-aware update checks, Dart and Elixir call detection, and decision sync edge cases.

**Upgrade:** `npm i -g openlore@3.3.0` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.2.0...v3.3.0

## [3.2.0] - 2026-09-13

**The release where OpenLore checks the locks before reading the map.**

- **See collisions before they land.** In-flight work now gets a real Git textual-merge verdict,
  and changed or newly added tests are always selected with a plain-language reason.
- **Find more of the code that actually runs.** Framework entry points, literal dispatch tables,
  and config-wired files now participate in reachability instead of looking accidentally dead.
- **Make governance portable.** Public-surface checks emit stable finding codes, recommend the
  appropriate SemVer bump, and can export SARIF for code-scanning workflows.
- **Give agents a better-sized map.** `orient` fits its entire answer to the requested token budget,
  while generated spec links are checked against structural evidence before they are presented.
- **Treat a repository like input, not a houseguest.** Git execution, network egress, symlinks,
  artifact reads, terminal output, MCP arguments, regex cost, and trust labels all gained stricter
  fail-closed boundaries. Dependabot is clear and the reviewed intentional-egress alerts are closed.

No breaking changes. Existing commands and configuration remain compatible with 3.1.x.

**Upgrade:** `npm i -g openlore@3.2.0` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.1.1...v3.2.0

## [3.1.1] - 2026-09-07

**The release where the first run stops being the worst run — and Windows joins CI.**

- **Install once, and every repository you open works.** `install` wires OpenLore at user scope and
  points at OpenLore's own CLI instead of an `npx` shim, so no console window flashes on Windows and
  a second repository needs no second setup.
- **Answer during the first build, instead of "no index found".** A partially built index serves what
  it already has, and an index that genuinely cannot be served says *why* rather than reporting absence.
- **The call graph names where it stops seeing.** Chained intra-object receivers resolve instead of
  going silent, and unresolved call shapes are disclosed as boundaries rather than assumed empty.
- **Windows is a tested platform, not a hope.** The unit suite runs on Windows in CI and ten defects
  it surfaced are fixed; the deny-list dropped from 49 tests to 2. Repository-relative paths OpenLore
  serves are POSIX on every platform.
- **The watcher and the serving path stop wasting work.** A flush can no longer skip silently, a
  deterministic-failure budget is not spent on a wait, per-call serving work is bounded, and serving
  caches invalidate on external writes.
- **Dependency and supply-chain upkeep.** Native tree-sitter grammars, LanceDB 0.38.0, Vitest 5, and
  the dev-dependency group are current; the `sharp` override moves to ^0.35.4 to clear the libheif
  advisory (GHSA-rgj7-g3m4-5g8c); CI now fails on a digest-less lockfile at the point it is fixable.

No breaking changes. No public API or configuration schema change from 3.1.0.

**Upgrade:** `npm i -g openlore@3.1.1` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.1.0...v3.1.1

## [3.1.0] - 2026-08-30

**The release where OpenLore learns the shape and vocabulary of a whole workspace.**

- **Analyze large workspaces by shard.** OpenLore detects package boundaries, supports explicit
  `workspace.shards` configuration and targeted `analyze --shard` runs, then assembles bounded,
  attributable workspace results without making a monorepo behave like one giant package.
- **Catch imported bundles up instead of starting over.** A clean bundle from an ancestor commit
  now applies the exact repository delta through the watcher's bounded converge-or-flag path;
  unverifiable, diverged, or oversized gaps still rebuild and disclose why.
- **Find code using the repository's own language.** Keyword search now expands queries through a
  bounded repository vocabulary, semantic results disclose score meaning and index freshness, and
  stale regions retain enough structural context to explain what needs rebuilding.
- **Understand more real-world source files.** Vue, Svelte, and Astro script containers participate
  in structural analysis, while the digest distinguishes languages with structural backing from
  files that are only counted.
- **Keep the agent loop honest.** New Claude Code and Codex enforcement hooks run repository policy
  checks during agent work, preserve concurrent settings edits, and fail safely at trust boundaries.
  Generate and Repair also disclose when OpenSpec validation did not run instead of presenting
  unvalidated prose as a completed specification.
- **Treat Pi as a first-class install target.** `install`, `connect`, dry-run, force, and uninstall
  flows now detect and configure Pi. The generated extension shim fixes the previously broken copied
  artifact while refusing to overwrite user-owned extensions by default.
- **Harden network, path, and architecture boundaries.** TLS verification opt-outs are scoped to one
  outbound surface at a time; configured spec roots and architecture-layer patterns are confined;
  incremental watcher work is bounded and preserves explicit freshness receipts under races.
- Adds a reproducible default-surface benchmark protocol and refreshes `web-tree-sitter` to 0.25.10.

This release is backward-compatible with 3.0.x. The programmatic API adds optional workspace,
retrieval, and stale-region receipt types; configuration schema 1.2.0 adds only optional sections.

**Upgrade:** `npm i -g openlore@3.1.0` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.0.1...v3.1.0

## [3.0.1] - 2026-08-23

- Release validation now builds the trusted OpenLore launcher before exercising hook
  installation tests, matching the required CI lane and preserving the production
  fail-closed behavior. No runtime behavior or public API changed from 3.0.0.
- Refreshes the compatible release toolchain and development stack: OpenSpec 1.10,
  Vitest 4.1.11, TypeBox 1.3.16, Vite 8.2.2, Inquirer 8.6, and CodeQL Action 4.37.8.

**Upgrade:** `npm i -g openlore@3.0.1`

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v3.0.0...v3.0.1

## [3.0.0] - 2026-08-23

- **Programmatic API migration:** analysis results now require `fromCache` and make
  `depGraph` optional when the persisted graph is missing or corrupt. Generation and full-run
  results are discriminated by `dryRun`; callers must narrow on `result.dryRun` before reading
  `pipelineResult`, `init`, or `analysis`. `GenerationReport.configSchemaVersion` is now required,
  and `openloreVersion` now consistently identifies the OpenLore package rather than the config
  schema. Dry runs no longer fabricate results for stages that did not execute. These are
  intentional breaking type-shape corrections for embedders.
- LLM prompt/response diagnostics are now disabled by default, require exact
  `OPENLORE_LLM_LOGS=1` opt-in, redact secrets, and retain at most six files or 300 MB;
  local telemetry documentation now matches its exact gate and recorded event domains.
- Repository config can no longer disable source-output secret redaction or force ignored files
  into generated LLM context; trusted operators retain explicit environment/CLI overrides.
- The minimum supported Node.js version is now 22.19, matching the runtime dependency floor;
  CI exercises that exact version before release.
- Drift results now carry required `analyzedFiles` and `filesOmitted` receipts. The drift CLI
  reserves exit `1` for confirmed drift and uses exit `2` when the check cannot run; reinstalled
  pre-commit hooks upgrade in place, validate JSON before blocking, preserve existing hook
  failures, and allow infrastructure failures with an explicit warning.
- Interference maps now retain unassessable branches, reject unsafe base guesses,
  disclose enumeration limits/failures, and stop treating shared reads as conflicts.
- Enforcement JSON schema version 3 normalizes governance finding severity to
  `info`, `warning`, `error`, or `critical` (`warn` is now `warning`) and adds frozen-baseline
  ratchet evidence.

**Upgrade:** `npm i -g openlore@3.0.0`

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v2.2.0...v3.0.0

## [2.2.0] - 2026-08-16

**The release where OpenLore learned to show its work.**

- Generate and repair now share bounded, provenance-rich evidence across agents.
- Analysis, daemon, MCP, and bundle lifecycles are safer under concurrency and untrusted input.
- Test selection, language detection, coverage reporting, and OpenSpec change status are more accurate.
- Releases now validate and promote one immutable package artifact.

Existing v2 API consumers remain compatible; coverage availability is explicit through `mappingCoverage`.

**Upgrade:** `npm i -g openlore@2.2.0` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v2.1.9...v2.2.0

## [2.1.9] - 2026-08-09

**The release where OpenLore stopped trusting the vibes.**

- Import resolution got smarter, including the deeply suspicious `.tsx` and `.jsx` twins.
- Stale analysis now says it is stale instead of confidently wearing last week's nametag.
- Repository secrets, hostile prompts, and wandering viewer file reads all meet firmer boundaries.
- First-run guidance and empty results now tell you what actually happened.

Everything is backward-compatible: no commands, options, exports, or config keys were removed.

**Upgrade:** `npm i -g openlore@2.1.9` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v2.1.8...v2.1.9

## [2.1.8] - 2026-08-02

**The release where `analyze` stopped caring how big your repo is.**

Last time `analyze` stopped dying on one hostile *file*. This time it stops dying on
the whole *repository*, however large. Plus we closed a security advisory, and the MCP
server finally leaves when you do. Everything is additive and backward-compatible.

### Security: a spec write that could escape the project root (GHSA-5j8x-q7q6-58j5)

`openlore generate` built each spec's output path from an LLM-derived `domain` field.
Against a repository you don't trust, a crafted value could steer that write *outside*
your project root. Now the domain is normalized to a single safe path segment and every
spec write goes through the same symlink-aware root guard the rest of the codebase uses —
an out-of-root path is refused, not written. Regression tests on both the source and the
sink, plus a structural guard so a future edit can't quietly reopen the door.

### `analyze` scales to any repo size

- **No more out-of-memory on large repositories.** Repo-wide enrichment scans are bounded,
  five superlinear scans are gone, and the background index no longer grows forever.
- **The CFG overlay stays in memory and only spills to disk when it's actually big** — the
  common case never touches the filesystem.
- **Adaptive heap + graceful degradation.** `analyze` sizes its own heap to the machine
  (cgroup-aware) and, when a repo is too big for a full pass, steps down a level instead of
  falling over. Any repo finishes with *some* answer, never a crash.
- **Deep import chains no longer overflow the stack** — cycle detection is iterative now.

### The MCP server leaves when you do

The zombie-process known issue from 2.1.7 is fixed: the stdio server's lifetime is now
bound to its transport, so when your agent closes stdin, the process (and its file watcher)
exits. No more stray `openlore mcp` holding caches after the session ends.

### Honesty, still the house style

- **The walker no longer hands back a silently smaller graph.** If it can't cover the whole
  corpus it says so — with a truncation receipt — instead of quietly analyzing less.
- **Git-derived signals tell the truth** about their own window: churn is measured over a
  real pre-change window, federation claims reflect the current tree, and change detection is
  work-tree-aware.
- **`generate` preserves your existing specs** instead of clobbering them on regeneration.

### Under the hood

- Property-based fuzzing now runs against the untrusted-input surface.
- Dependency bumps: commander 15, chalk 6, ora 9, transformers 4.

### Known issues

- **A config missing its `analysis` section still crashes `analyze`** with an internal
  `TypeError` (and `doctor` still calls that config healthy). Not a regression — carried over
  from 2.1.7. If you hand-edit `.openlore/config.json`, keep the `analysis` block, or re-run
  `openlore init`.

---

**Upgrade:** `npm i -g openlore@2.1.8` — or `openlore update`.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v2.1.7...v2.1.8

## [2.1.7] - 2026-07-26

**The release where `analyze` stopped dying and started explaining itself.**

Three things this time: analysis got faster, it got harder to crash, and — the theme —
it got much better at admitting what it *didn't* do. Everything is additive and
backward-compatible. If OpenLore has been working for you, upgrade and it keeps working.

### `openlore analyze` no longer dies on a hostile file

One 300 KB file could kill the whole run with a single line of C++ and exit code 134:

```
libc++abi: terminating due to uncaught exception of type Napi::Error
```

No stack, no error line, no artifacts, no clue which file did it. Delightful.

The culprit was a file that parsed into a tree **100,002 nodes deep**, which overflowed
the stack inside a native call — where a JavaScript `try`/`catch` can't reach. Two fixes:
the tree walk no longer uses the call stack, and every parse is now bounded by a per-file
budget (20 s, generous on purpose; the slowest real file in this repo is under a second).
A file that blows the budget is set aside and *reported*, not waited on.

Same repository, before and after: **exit 134 → exit 0**, and **217 s → 52 s**.

If you'd rather wait than be told, `OPENLORE_PARSE_BUDGET_MS=0` turns the bound off
entirely and restores the old behavior exactly.

### Fewer files skipped in silence

"Files skipped: 3" told you nothing and worried you slightly. Now it says *why*
(`pattern 2, gitignore 1`), and any file the analyzer set aside is recorded with a
machine-readable reason that `analyze`, `doctor`, and the MCP tools all read from the
same place — so they can't tell you three different stories about one repository.

While a run is going, a file that's taking unusually long gets named on stderr, so
"why is this slow" has an answer that isn't "attach a debugger."

### Analysis got quicker

- **Pass-1 extraction runs on a worker pool** — call-graph build 19.1 s → 7.3 s on this
  repo; full `analyze --no-embed` 24.6 s → 18.1 s. Byte-identical output.
- **Unchanged files aren't re-parsed.** A content-hash memo takes `--force` 45–54 s down
  to 36–39 s on a re-run.
- **Reachability is precomputed at analyze time**, so the tools that traverse it just look
  things up: coverage-gaps 346 ms → 6.4 ms (54×), test selection 575 ms → 117 ms (4.9×),
  measured at 50k nodes / 200k edges.

### Security: analyzing a repo you don't trust

OpenLore reads whatever you point it at, which means a repository can try things. Ten
findings closed against that threat model, plus a separate fix for terminal control
sequences. Highlights:

- A cloned repo's `.openlore/config.json` could redirect the LLM endpoint and switch off
  certificate verification — collecting your `ANTHROPIC_API_KEY` on your next `generate`,
  `drift`, or commit. Repo-supplied values are now ignored unless they point at loopback;
  your own `--api-base` / env vars still work, because those come from you.
- A filename could carry raw terminal escapes into OpenLore's output. A forged
  `[ok] all checks passed` is an attack, not a cosmetic glitch.
- Two regexes could be made to hang on crafted input.

Dependency and workflow scanning now run automatically in CI.

### Also

- Windows paths with backslashes no longer split incorrectly.
- Four places where a tool reported `0` for something it had never actually computed.

### Known issues

Two defects an end-to-end pass found are **not** fixed here. Both are tracked and queued for the
next release; neither is a regression from this one.

- **The MCP stdio server doesn't exit when its client closes stdin**, once a call has started the
  file watcher. Every agent session leaves a process holding a watcher and its caches. Workaround:
  kill stray `openlore mcp` processes, or use `openlore serve`, which reaps itself when idle.
- **A config missing its `analysis` section crashes `analyze`** with an internal `TypeError`, and
  `doctor` reports that same config as healthy. If you hand-edit `.openlore/config.json`, keep the
  `analysis` block — or re-run `openlore init`.

---

**Upgrade:** `npm i -g openlore@2.1.7` — or `openlore update`.


## [2.1.6] - 2026-07-19

**The boring release. We mean that as the highest compliment.**

v2.1.5 made OpenLore pleasant to start using. This one makes it hard to break. Forty-five
changes, and not one of them adds a knob you have to turn: no new required config, no tool or
command or language removed, no LLM anywhere in the serving path. What changed is that the
substrate now tells the truth more stubbornly and falls over less often — the same answers, the
same speed, fewer surprises at 2am.

A good memory is one you stop thinking about. That was the whole goal here.

Everything below is **additive and backward-compatible**. If OpenLore has been quietly working
for you, upgrade and it will keep quietly working — just with fewer sharp edges you were never
supposed to touch.

### The index looks after itself now

- **Reads can no longer destroy your index.** Opening the graph store for a read used to be able
  to drop tables on a schema mismatch; now a read is a read. A version bump rebuilds through the
  one path that owns rebuilds, a schema mismatch reports "not ready" instead of nuking your data,
  and a genuinely corrupt store gets quarantined as `*.corrupt-N` rather than silently reused.
- **Staleness heals itself.** When the read path notices the index has drifted from the code, it
  kicks off an at-most-once background repair and tells you it's doing so — instead of handing you
  stale answers with a straight face. `openlore doctor --fix` covers the rest.
- **Analysis is now deterministic.** Analyze the same commit twice and you get byte-identical
  artifacts — sampling is seeded, aggregation is order-stable. No more phantom diffs from a graph
  that couldn't make up its mind.
- **Artifact writes are atomic and locked.** Every analysis artifact is written all-or-nothing
  behind a single lock, so a crash mid-write leaves you with the old good file, never half a new
  broken one.
- **A crashing event no longer takes the daemon with it.** An async watcher/stream error is caught
  and logged instead of felling a long-lived process — the watcher survives the day.

### The graph stops fibbing about your code

A pile of parser-fidelity fixes, all in service of one thing: the call graph should describe the
code you actually wrote.

- **Route handlers stay connected.** TS/JS route lines are now masked length-preservingly instead
  of skeletonized, so route→handler edges stop drifting and handlers stop being mislabeled dead.
- **More exports are seen.** `async`, generator, `abstract`, `default async`, and `const enum`
  exports are recognized, and comment-shifted line numbers are corrected.
- **Clone detection stops crying wolf.** String-literal-aware normalization means a truncated
  literal no longer produces a false "100% identical" verdict.
- **Ambiguous calls are disclosed, not guessed.** When the resolver can't be sure which function a
  call reaches, it says so instead of confidently binding to the first match.
- **Non-ASCII filenames stop vanishing.** Every git path-listing spawn now runs with quoting off,
  so files with accents or CJK names stay in the graph.
- **Sub-word search actually matches.** Identifier-aware BM25 tokenization means searching `parse`
  finds `parseConfig`; the tokenized corpus is persisted, so cold starts are ~90% faster and the
  tokenizer stamp guards serving end-to-end. Parse-health is disclosed rather than silently
  swallowed, and language detection runs through one guarded detector.

### Secrets stay secret, servers stay closed

- **Authorization headers are fully redacted** — including the credential half of `Basic` auth —
  and a redaction cycle returns a redacted twin, never the original value it was trying to hide.
- **`serve.json` is validated at every reader** through one shared validator, with an outbound
  SSRF guard, so an untrusted descriptor can't point the daemon somewhere it shouldn't go.
- **The view server now sits behind the serve daemon's request guard**, closing the last local
  HTTP surface that wasn't protected against DNS-rebinding.
- **Node floor raised to where `node:sqlite` actually exists** — and OpenLore probes for the
  capability rather than trusting the version string.

### Governance you can trust

- **A rejected decision stays rejected.** One shared status-transition table locks every promotion
  door (MCP, API, CLI), so `sync` or `approve` can't quietly resurrect a verdict you turned down.
- **Decision autopilot** (opt-in): auto-accept governance with an append-only audit ledger, for
  teams who've decided they trust the gate.
- **The conclusion contract is enforced at dispatch** — a tool that's supposed to return an answer
  can't accidentally hand back a graph to traverse — and MCP↔Pi tool parity is guarded in both
  directions, so the two surfaces can't drift apart.
- **Federation degrades gracefully:** an empty fingerprint is baselined at first sight and a
  corrupt registry degrades instead of blocking, so a half-set-up peer never wedges the fleet.

### CLI & config, cleaned up

- **`--config` is finally honored** — an explicit config path is actually read, and it's fatal if
  it's wrong rather than silently ignored.
- **`.openlore/config.json` is validated:** typo'd keys get a did-you-mean, type mismatches and
  version skew are disclosed (diagnostics go to stderr, so machine-readable output stays clean).
- **Uniform output across every command:** one color layer, honest summaries, one vocabulary, and
  base-refs that resolve-or-disclose instead of silently falling back to `main`.
- **Install detection is evidence-based** — OpenLore figures out how it was installed and never
  mutates the wrong (e.g. global vs local) install.
- **`openlore serve` now reports the same `substrate` default (13 tools) as `openlore mcp`**, and
  every help string, docstring, and doc entry names that one default through a single constant
  (change `fix-default-preset-claims`). Pass `--preset navigation` for the lean 10-tool surface.

### New this release

- **`locate_symbol_span`** — a read-only, staleness-checked "where does this symbol live right
  now" lookup a host can trust before it edits (fresh / stale / ambiguous / not-found, never a
  confident wrong line).

### Under the hood

- Specs refreshed to match the current architecture; shipped-change statuses reconciled with git
  reality; quantitative doc claims (language counts, the test floor) are now pinned to code by a
  guard test. The epistemic-lease weight table is complete and bound to the registry. `tree-sitter-c-sharp`
  is pinned to the ABI-matching `^0.21.3`. Assorted test-suite flakes defused.

The version is read from `package.json`, so `--version` and the `tools/list` banner track this
bump automatically — nothing to configure.

## [2.1.5] - 2026-06-28

**Happy-path polish + the benchmark-cleared `substrate` default** (PR #218, change
`refine-happy-path-and-defaults`). This release raises the *first-five-minutes / first-five-tool-calls*
quality of OpenLore to the level of its capability: it makes opt-in features discoverable, the CLI and
tool surface legible, first use honest, and verbose output economical — and, on a benchmark run across
two models and both repo tiers, flips the default MCP surface to the both-faces `substrate` preset.

Everything is **additive and backward-compatible** — no tool, command, preset, language, or capability
removed; no required config added; deterministic and local-first (no LLM in any serving path). The two
behavior changes below each ship with a one-flag/one-param escape, so callers that want the prior
behavior keep it. The runtime version is read from `package.json`, so `--version` and the `tools/list`
banner track this bump automatically.

### Changed

- **Default MCP surface is now the `substrate` preset (13 tools, both faces)** — flipped from the
  10-tool `navigation` preset. A default `openlore install` / bare `openlore mcp` now exposes the
  navigation graph-traversal core **plus** the three highest-value governance reads (`recall`,
  `verify_claim`, `blast_radius`), so an agent is both-faced out of the box. The flip cleared the
  `DefaultSurfaceRevealsAllFaces` gate: deterministic token economy (~4.5k tokens, +1.2k over
  navigation, within the ~10k tool-search threshold) and face coverage, **plus** an agent benchmark via
  the Claude Code CLI — selection accuracy (substrate 90% vs navigation 80% shared, 100% vs 0%
  governance) and end-to-end task completion across **two models (sonnet + the weaker haiku) and both
  repo tiers** (100% correctness everywhere, no regression, substrate cheaper on 3 of 4 cells). Recorded
  as decision `c79ec7ca` / **ADR-0023, superseding ADR-0022**. **Escape:** `--preset navigation`
  restores the lean navigate-only core; `--preset full` still wires all 72 tools.
- **Verbose tools are concise by default** (`ConciseByDefaultDetailedOnRequest`) — `get_duplicate_report`
  and the four list inventories (`get_middleware_inventory`, `get_schema_inventory`,
  `get_ui_component_inventory`, `get_env_vars`) now return a concise summary (totals + a sample + a
  truncation receipt naming the fuller call) instead of the full payload. Measured **−87%**
  (`get_duplicate_report`) and **−45%** (`get_env_vars`) on this repo; small inventories return in full
  (no data lost). **Escape:** `responseFormat: "detailed"` returns the complete payload.
- **`get_ui_components` → `get_ui_component_inventory`** — renamed for consistency with its
  `get_*_inventory` siblings. The prior name keeps working forever as a permanent deprecated **alias**;
  no caller breaks.

### Added

- **`openlore features`** — lists every opt-in feature (embeddings, covering surfaces, enforcement
  policy, panic, spec store, federation, …), whether each is active, and the one command/snippet to turn
  it on. Answers "where do I turn on X?" with zero required config. `--json`, `--inactive`.
- **Job-grouped `openlore --help`** — the ~49 commands are grouped by job (set up · navigate · govern ·
  inspect · multi-repo · advanced/experimental) instead of one flat list; nothing is hidden.
- **Structured ready-or-honest first use** — a graph tool invoked before the index exists returns a
  machine-readable `{ notReady, reason, remedy }` (or self-bootstraps) instead of a silently-empty
  result, so an agent never mistakes "no index" for "no findings."
- **Documentation index** — `docs/README.md` maps a task to the one canonical page; overlapping pages
  cross-link to their canonical source; stale pages carry redirect banners.
- **Preset benchmark harnesses** — `npm run bench:surface` / `bench:selection` / `bench:completion`
  (deterministic + Claude Code CLI) reproduce the default-flip evidence; `bench-agent.ts` gains additive
  `--results-json` / `--with-only` hooks.

### Notes

- `ProgressiveCatalogDisclosure` is satisfied by the shipped server-side design (preset fallback +
  per-tool `annotations.family`). Native `defer_loading` / Tool Search is a client/API responsibility an
  MCP server cannot emit, and the server-side `list_changed` alternative was rejected because it
  invalidates the prompt cache the requirement asks to preserve.

## [2.1.4] - 2026-06-27

The largest release since v2.1.2: everything merged since the `v2.1.3` tag (PRs #183–#216) plus the
**capability-family taxonomy + `substrate` preset + `openlore mcp --list-tools`** and the
behavior-preserving **call-graph modularization** (PR #217). All changes are **additive and
backward-compatible** — no breaking changes to tools, schemas, or stored data — and **deterministic and
local-first** (no LLM in any serving path), per the north-star decision `c6d1ad07`. The CLI and the MCP
server read the version from `package.json`, so both report `2.1.4`.

### Added

- **Capability-family taxonomy + `substrate` preset + `openlore mcp --list-tools`** (PR #217;
  change `unify-navigation-and-governance-substrate`) — names what OpenLore already is: **one
  structural substrate with two faces** — a *read* face that navigates the graph and a *write/check*
  face that anchors facts and weighs changes — not two products. Every one of the **72** MCP tools now
  declares exactly one of six **closed capability families** — `navigate` · `change` · `remember` ·
  `verify` · `coordinate` · `federate` — surfaced in each tool's MCP `annotations.family`, so a wide
  surface stays discoverable by family instead of a flat list of 72 names. A new **`substrate` preset**
  spans both faces out of the box — the `navigation` graph-traversal core plus the three highest-value
  governance *reads* (`recall`, `verify_claim`, `blast_radius`). Per ADR-0022's evidence rule the
  **active default stays `navigation`** until an agent benchmark clears the wider one; `substrate` ships
  as a selectable preset. New **`openlore mcp --list-tools`** prints the active surface grouped by
  family. Adjacent tools that answer genuinely distinct questions now cross-reference each other in
  their descriptions (`NoRedundantConclusions`), and `tool-contract.test.ts` fails CI if a tool forgets
  a family or an adjacent tool drops its sibling reference. **No new tool, dependency, LLM, or persisted
  artifact.** Reference: `openspec/changes/unify-navigation-and-governance-substrate/`.

- **Codebase style fingerprint — `get_style_fingerprint`** (STRUCTURAL-CONTEXT-PATTERNS proposal 1) —
  a **descriptive, deterministic per-language idiom profile** so an agent matches the house style
  instead of its training-prior default. During the *existing* tree-sitter walk (no second parse, no
  LLM) the analyzer tallies a fixed, closed set of idiom counters — function form (arrow / declaration
  / method), binding (`const` / `let`; Go `:=` / `var`), conditional (ternary / `if`), async (`await` /
  `.then`), string (template / concatenation), function-naming case — and rolls them up to the
  repository, each community/region, and (on request) a single file, each reported as
  `{ dominant, ratio, samples }`. **Honest by construction**: a counter below a fixed evidence floor
  reports a null signal, and a choice the language/formatter *enforces* (Go ties identifier case to
  visibility) reports `enforced` rather than a tautological `1.0`. **Descriptive, not prescriptive** —
  no lint judgment, no composite style score. Persisted as its own `style-fingerprint.json` (the hot
  `llm-context.json` stays lean) and incrementally refreshed under the watcher. `orient` also carries a
  compact `regionStyle` line for the touched region, and the `get_language_support` matrix now derives
  the `styleFingerprint` capability from the live extractor set (TypeScript/JavaScript/Python/Go).
  Opt-in `get_style_fingerprint` MCP conclusion tool (`--preset full`, not the lean default) and the
  `openlore style-fingerprint` CLI (read-only, never blocks). Full surface count 67 → 68. Reference:
  `openspec/changes/add-codebase-style-fingerprint/`.

- **Public API surface contract — `certify_public_surface`** (FEATURE-UPDATES proposal 2) — certify
  whether a working-tree diff breaks the package's exported contract. With no base ref the tool returns
  the **public surface** (exported symbols + signatures); with a base ref it returns a deterministic
  **breaking-change verdict** — each changed export classified `breaking` / `non-breaking` /
  `potentially-breaking` (removed/renamed export, added required param, narrowed param/return type,
  reduced visibility), each breaking one paired with the **in-repo consumers it breaks**, plus an
  overall summary. **Conservative by construction**: a change it cannot *prove* compatible is
  `potentially-breaking`, never silently safe — no type checker, no build. A renamed export is reported
  as a rename (not remove+add) via symbol-identity continuity; external/unindexed consumers are
  disclosed as a known-unknowable boundary. Signature classification covers TypeScript/JavaScript/Python
  (others fail-soft to surface membership). Distinct from `change_impact_certificate` (paths *into* a
  surface) — this certifies the exported contract's *shape*. Opt-in `certify_public_surface` MCP
  conclusion tool (`--preset full`, not the lean default) and the `openlore certify-public-surface` CLI
  (read-only, never blocks). Full surface count 66 → 67. Reference:
  `openspec/changes/add-public-api-surface-contract/`.

- **Symbol identity continuity — memory survives renames & moves** (FEATURE-UPDATES proposal 1) — a
  renamed or moved symbol no longer orphans the memories and decisions anchored to it. At each
  `openlore analyze`, OpenLore snapshots the prior graph, detects symbols that disappeared (anchored,
  now-unresolved) and appeared (new), and **carries the anchors forward** to the new symbol with
  `carriedAcross: { from, reason, basis, atCommit }` provenance — turning a silent `orphaned` into a
  `fresh`/`drifted (carried)` recall that `recall` surfaces with the provenance. Matching is deliberately
  conservative and threshold-free: `exact-body` (byte-identical span — a pure move) or `exact-signature`
  (the body is identical *modulo the symbol's own name* — a rename, verified by substituting the new name
  back to the old and checking the recorded baseline hash), admitted only on a strict one-to-one match
  and only when the name-independent body is unique among new symbols. A genuinely deleted symbol is
  **never** re-anchored onto an unrelated newcomer that merely shares a parameter shape; an ambiguous move
  stays orphaned and discloses `possiblyMovedTo: [...]` candidates instead of guessing. Test symbols are
  never carry targets. The anchor's `contentHash` baseline is preserved, so the existing freshness engine
  remains the single source of truth. No graph-schema change, no new MCP tool, no LLM, no clock; new
  anchor fields are additive (legacy stores load without migration). Trigger is full `analyze` (the
  incremental-watcher path is a deferred follow-up). Reference:
  `openspec/changes/add-symbol-identity-continuity/`.

- **Call resolution recall — re-export / barrel resolution** (FEATURE-UPDATES proposal 4) — the import
  resolver now follows re-export chains (`export { x } from`, `export * from`, and the TS ESM
  `.js`-specifier forms) through any depth of barrel to a symbol's **true definition**, and that
  re-export-aware map is **threaded into call-edge resolution** (Pass 2), which production builds never
  did before — so a cross-file call resolves to its real target at `import` confidence (or the new
  `re_export` confidence when a barrel hop was followed) instead of falling through to the ambiguous
  first-same-named-candidate (`name_only`). Cycle-detected and depth-bounded; gated to `imports`-capable
  languages; fail-soft. Strictly additive: when no re-export applies the result is identical to the direct
  target, and directly-resolved edges (`same_file`/`self_cls`/`type_inference`) are never dropped or
  downgraded. **Dogfood on this repo:** ambiguous `name_only` call edges fell 1067 → 87 (−92%), precise
  cross-file edges rose 0 → 1326 `import` + 21 `re_export`, unresolved `external` fell 8742 → 8563, and
  **29 symbols moved off the false-dead / false-entry-point list** (e.g. `EdgeStore.open`, reported as
  having zero callers, recovered its real 22) — raising the soundness floor under every reachability
  conclusion (`find_dead_code`, `select_tests`, `analyze_impact`, `blast_radius`,
  `report_coverage_gaps`) at once. The resolved map is also threaded into the **incremental watcher**
  (new `collectReExportBarrels` pulls barrel files into the subset for export-indexing only), so an
  incremental rebuild converges to `analyze --force` on barrel edges instead of degrading them to
  `name_only` (parity oracle Scenario 4). **Python relative imports now resolve too:** the leading-dot
  module form (`from .impl import x`, `from ..pkg.mod import y`) is resolved to the true file, and
  function-level (deferred / cycle-breaking) imports are captured — dogfooding a real Python repo this
  took precise cross-file `import` edges from 0 → 102 and cut ambiguous `name_only` from 156 → 58,
  making the registry's Python `imports` capability functional. A structural audit during
  implementation found the proposal's other edge classes — interface→implementation, override, and
  single-implementor dispatch (items 2/3) — **already delivered** by the shipped CHA pass
  (`add-type-hierarchy-resolved-dispatch`); they are cross-referenced, not re-implemented. No graph-schema
  change, no new MCP tool, no LLM. Reference: `openspec/changes/add-call-resolution-recall/`.

- **Structural test-coverage gaps + `report_coverage_gaps`** (FEATURE-UPDATES proposal 5) — a
  deterministic, graph-derived report of important code with **no reaching test**, ranked by
  `hub`/`chokepoint` significance. It is the structural **inverse** of `select_tests`: seed on every
  test node plus the production side of every `tested_by` association, forward-reach to the
  test-reachable set, and report the internal code outside it (test/generated/vendored/`.d.ts`
  excluded). No test run, no coverage instrumentation, no runtime, no LLM — the graph already encodes
  the answer. **Gaps-only and honest:** it reports "no reaching test" and never claims a symbol is
  "tested" (reachable-from-a-test is not behavior-verified); a gap with no caller at all is labeled
  *also-dead* (distinct from `find_dead_code`), an untested entry point is *untested-not-dead*, a scope
  that resolves to nothing is disclosed (never a reassuring "0 gaps"), scoped counts range over the
  in-scope set, and a stale/degraded index is surfaced in the human view (a degraded index manufactures
  false gaps). Ranking uses labels + raw evidence — no composite score, no tuning constant. Scope to a
  diff (`changedSymbols`/`diffRef`) or a region (`filePattern`); `directResolvedOnly` for a stricter
  (more gaps, more certain) report whose also-dead labeling shares the gap basis. Two surfaces: the
  opt-in `report_coverage_gaps` MCP conclusion tool (`--preset full`, not the lean default) and the
  `openlore coverage-gaps` CLI (read-only, never blocks). Distinct from `get_test_coverage` (spec-tag
  based). Full surface count 65 → 66. Reference: `docs/coverage-gaps.md`.

- **Declarative language-support registry + `get_language_support`** — the per-language knowledge
  OpenLore already encodes (call-graph extractor, CFG `SPECS` table, signature extractor, type-inference
  engine, IaC projector) is now consolidated behind one declarative capability registry
  (`src/core/analyzer/language-support.ts`), and per-language coverage is observable. Capabilities:
  `signatures`, `callGraph`, `imports`, `cfgOverlay`, `typeInference`, `styleFingerprint`,
  `iacProjection`. The registry is **derived** from the live extractor structures (not hand-listed), so
  the coverage matrix cannot silently over-claim — a behavioral test cross-checks every cell against the
  real extractor (every member of every capability set, including each `IAC_LANGUAGES` ecosystem run
  through the real analyze pipeline, plus an exact predicate assertion for `cfgOverlay`/`iacProjection`). Two
  surfaces: a **Language coverage** matrix in `.openlore/analysis/CODEBASE.md`, and the opt-in
  `get_language_support` MCP conclusion tool (repo-detected languages, or a named language as a pure
  registry lookup — fail-soft for unknown languages). Makes a quiet structural result interpretable
  ("calls unsupported for L" vs. "no callers"). No extraction-output change, no new dependency, no LLM.
  Full surface count 64 → 65. Canonical reference + "add a language" checklist: `docs/language-support.md`.

- **`map_in_flight_conflicts` — cross-actor interference map** (PARALLEL-WORK proposal 4). The team
  version of `plan_parallel_work`: instead of a caller-supplied task list it harvests every change in
  flight — local branches (git), open PRs (`gh`), and any supplied agent task descriptors — as
  actor-attributed nodes and runs the shared hazard classifier across all of them. Each footprint is
  derived from the change's ACTUAL diff: hunks map to the enclosing symbols of a re-parsed base
  snapshot, and the per-symbol `writeMode` is read off the hunks (`append` iff pure-insertion, else
  `modify`), so two PRs appending disjoint entries to the same dispatcher resolve to `shared-append`,
  not a false WAW — with no `writeMode` declaration. A change whose diff can't be fetched or whose
  symbols don't resolve is labeled "not assessed", never a false "no conflict". Read-only and stateless
  (no watcher/poll/persisted store); opt-in `federation` matches in-flight changes across repository
  boundaries by content-addressed stable id. Advisory; WAW pairs emit the policy-governable
  `cross-actor-conflict` finding a CI check can gate on. In the opt-in `coordination` and `federation`
  presets (not the lean default). Full surface count 63 → 64.

- **Index integrity attestation** — `analyze` now writes `.openlore/analysis/index-attestation.json`
  (schema version, committed production counts, content digest) deterministically. On load the
  persisted graph index is reconciled against it into a `healthy | degraded | mismatched` verdict:
  a schema-version drift is `mismatched`; a store materially smaller than the build committed (after a
  WAL checkpoint-and-recount retry, with a small-repo exemption) is `degraded`. A non-healthy index is
  never silently served — it emits a recoverable signal, surfaces on `get_health_map` as
  `indexIntegrity`, and rides the `confidenceBoundary.integrity` of `find_dead_code` / `select_tests` /
  `analyze_impact` / path tracing so a negative conclusion over a broken index is labeled
  (`complete: false`) rather than asserted. The incremental watcher keeps the attestation's counts in
  lockstep so ordinary editing never false-flags `degraded`. Advisory by default; deterministic, no LLM,
  no new MCP tool. Extends the "never present absence as current fact" store ethos to the graph index.
- **`verify_claim` `decision-current` kind** — verify a recorded decision is still
  authoritative before an agent cites it to a human ("decision X governs this, so it's
  safe"). `subject` is an 8-char decision id; the verdict is `confirmed` (recorded, not
  superseded, not rejected), `refuted` (superseded — naming the live superseder to cite
  instead — or rejected), or `unverifiable` (unknown/malformed id). It reads the same
  decision-store retirement graph the `stale-decision-reference` finding walks, so the
  active (`verify_claim`) and passive (`recall` / `openlore enforce`) surfaces can never
  disagree, and it does not touch the structural call-graph verifier. No new MCP tool
  (stays in the opt-in `verify` preset); deterministic, no LLM. Closes the deferred
  `verify_claim` clause of the finding-enforcement-policy change.

- **Unified finding-enforcement policy** — a single `enforcement.policy` block in
  `.openlore/config.json` maps a stable governance finding `code` to one enforcement
  class (`blocking | advisory | off`), decoupling a finding's intrinsic severity
  (owned by its source) from the repository's risk posture. The new `openlore enforce`
  gate collects findings from every in-scope source, resolves each through the single
  policy, and in `--hook` mode blocks the commit only on a `blocking`-classed finding
  (advisory by default; `off` findings stay visible, never invisible). The legacy
  `blastRadius.block` / `impactCertificate.block` configs lower onto it (a direct
  policy entry wins). Adds the deterministic `stale-decision-reference` finding — a
  live, authoritative artifact (approved decision / non-orphaned anchored memory /
  spec requirement) that still cites a superseded decision — also surfaced as a
  `staleDecisionRef` signal on the `recall` MCP tool's output. No new MCP tool;
  deterministic, no LLM. Flags: `--hook`, `--install-hook`, `--uninstall-hook`,
  `--json`, `--base`.
- **`openlore review` — deterministic structural PR review (#188).** A new no-LLM CLI
  command that composes the structural delta (`structural_diff`: removed/added/
  signature-changed symbols + the callers they leave stale) and the blast radius
  (`computeBlastRadius`: hubs, layers, tests to run, and the spec/memory/decision drift
  the change introduces) for a `base..head` range into one conclusion-shaped Markdown or
  JSON briefing. No new MCP tool, no new structural computation. Ships with a bundled
  GitHub Action (`.github/actions/openlore-review`) that posts it as a single sticky PR
  comment — created once, updated in place by a hidden marker, never duplicated — plus a
  copy-paste workflow. Advisory by default (exit 0); opt-in gating via the existing
  `blastRadius.block` convention. Degrades honestly (no index → structural delta only +
  "run `openlore analyze`"; non-git / unreachable base / unwritable `--out` disclosed,
  never a crash). The Action activates once a published `openlore` ships `review`.
- **OpenSpec plugin manifest (marketplace Phase 1)** — OpenLore is the inaugural
  OpenSpec marketplace plugin. It now ships a declarative plugin manifest (the
  `"openspec"` key in `package.json`, vendored schema
  `schemas/openspec-plugin-manifest-v1.json`) that OpenSpec reads to discover,
  surface, gate, and invoke OpenLore as a subprocess without importing its code.
  New `openlore plugin-manifest emit|validate` inspects/validates it — named
  distinctly from the federation `openlore manifest` so the two never collide. The
  host loader and curated registry are built separately in the OpenSpec repo.
- **Task-scoped context injection** — `openlore install` now wires a Claude Code
  `UserPromptSubmit` hook running `openlore orient --inject`, which orients on your
  submitted prompt and injects a bounded, deterministic, ignorable orientation
  block *before the agent's first turn* — amortizing the per-task `orient`
  round-trip the Value Scorecard attributes the small/familiar loss case to. A
  deterministic relevance gate keeps it out of weak/shallow tasks (degrading to a
  one-line pointer); it is fail-open (never breaks a turn) and reuses the lean
  `orient` output (no new MCP tool). Disable or tune via the `contextInjection`
  block in `.openlore/config.json` (`mode: "off"`, `tokenBudget`, gate thresholds).
  Adapters without a pre-turn hook (Cursor/Cline/Continue/AGENTS.md) fall back to
  the instruction block (#184).

### Changed

- **Call-graph builder modularized behind a stable barrel** (PR #217; change
  `modularize-call-graph-builder`) — `src/core/analyzer/call-graph.ts` (the repo's most-imported file,
  ~155 importers) was **5,425 → 4,745 lines**, decomposed into six cohesive sibling modules
  (`call-graph-types`, `-extract`, `-external`, `-complexity`, `-cfg`, `-builtins`). **`call-graph.ts`
  re-exports every previously-importable name**, so none of the 155 importers moved and the public
  import surface is byte-for-byte identical (23 exported names, 0 added/removed). Each extraction was
  verified **byte-identical** by a graph+helper snapshot oracle (and the full analyzer suite), so graph
  output is unchanged. A `stable call-graph barrel` test locks the invariant. The remaining
  higher-coupling sections (dispatch-synthesis, grammar loading, the attribution hub) are intentionally
  deferred/out-of-scope — see the proposal for the value-vs-risk rationale. Pure internal hygiene: no
  feature, dependency, LLM, or persisted artifact.

- **CLI front door now describes the product and steers to one-command setup.**
  Bare `openlore` / `openlore --help` previously opened with the legacy spec-gen
  framing ("Reverse-engineer OpenSpec specifications…") and a Quick start that sent
  new users to `openlore generate` (LLM/API-key-gated). The program description now
  reads "Persistent architectural memory for coding agents" (served via `orient` +
  MCP), the `--help` epilog leads with "Get started (one command): `openlore install`"
  and groups commands into no-API-key **Core** vs optional **Spec authoring**, the
  stale `test` line now reads "Report spec test coverage" (it never generated tests),
  and `openlore doctor` recommends `openlore install` when config/analysis is missing.
  `openlore install` and `openlore doctor` are documented in the CLI reference (#188).

- **The default MCP tool surface is now lean (behavior change).** A bare
  `openlore mcp` and a plain `openlore install` now wire the 10-tool `navigation`
  preset — the Spec 14 benchmark-winning graph-traversal core — instead of all 62
  tools. Schemas for tools the agent never calls are pure per-request overhead, so
  breadth is now opt-in. The full 62-tool surface is one explicit selector away:
  `openlore mcp --preset full` / `--all-tools`, or `openlore install --preset full`.
  No tool was removed; every capability stays reachable via its named preset
  (`minimal`, `memory`, `verify`, `federation`, `full`). When the lean default is
  active, the server advertises the opt-in once through the MCP `initialize`
  `instructions` channel (zero extra tool schemas). `openlore serve` now also
  accepts `full` as an alias of `all`, and `openlore install` / `connect` accept
  `--all-tools` (#185).

  **Migration — repos that gate commits.** The lean default does **not** include the
  governance tools the decisions pre-commit gate uses (`record_decision`,
  `check_spec_drift`, `detect_changes`). If you rely on that workflow, re-install
  with `openlore install --preset full` (all 62) or `--preset minimal` (the
  governance core) to wire them back.
- **Config-key ownership** — when OpenSpec owns `openspec/config.yaml`, OpenLore now
  writes only its `openlore` key and preserves every other key and comment
  byte-for-byte (a top-level-block string splice that keeps CRLF line endings,
  inline-comment spacing, and folded scalars intact); it refuses to overwrite a
  malformed host config rather than risk clobbering it.

### Fixed

- **`openlore orient "<task>"` now honors a bare positional task.** Previously only `--task` was read,
  so the most natural invocation — a positional task — silently fell through to the no-task session
  primer and exited `0`, doing no orientation (and a stray `--limit` went unvalidated). A positional
  task is now accepted (`--task` still wins if both are given); with no task, the install SessionStart
  hook's `orient --json` still prints the primer, unchanged. (v2.1.4 pre-release QA dogfood.)
- **Same-named nested functions no longer collapse into one call-graph node.** Two `function helper(){}`
  in different methods, two `const cleanup = () => {}` arrows in one function, or a nested function
  colliding with a same-named top-level one previously shared one id and were merged at id aggregation
  (last-write-wins) — one real function was silently dropped and its edges/fan-in/out folded into the
  survivor. Pre-existing across every language; it surfaced while making `this.method()` resolution
  load-bearing. Fixed for both the dedicated extractors (TS/JS, Python, Go, Rust, Ruby, Java, C++,
  Swift, Dart, Elixir) and the shared query-spec extractor (C#, Kotlin, Scala, PHP, Lua) — whose
  extraction-time overload-dedup no longer drops a genuinely nested twin before disambiguation, so C#/
  Kotlin/Scala nested functions split too (true overloads still collapse). A genuinely nested function
  (byte-contained in another function node with a *different* id) now gets a stable, scope-qualified id
  derived from its enclosing scope — `file::A.m1/helper`, with
  a document-order ordinal `…/helper#2` for same-scope twins — never a byte offset, so it is **not**
  reported removed-and-re-added by `structural_diff` / `change_impact_certificate` when unrelated code
  shifts. Intentional collapses are preserved: an `export function` / decorated-definition wrapper
  (a same-id container = the same function matched twice) and sibling collisions (re-assigned members,
  same-file container homonyms) stay one node. The re-keyed node also carries its **CFG overlay** with
  it (collected by start byte, re-attached to the final id), so `analyze_error_propagation` / def-use
  resolve a nested function's control flow by its node id with no last-write-wins loss or orphaned
  overlay. Incoming calls resolve by **lexical scope** — a method's `validate()` binds to its OWN nested
  twin and a recursive nested `visit(){ … visit() … }` recurses to itself, instead of every incoming
  call misrouting to whichever twin sorts first (verified end-to-end: `analyze_error_propagation` on
  `processB` now reports its own `TypeError`, not `processA`'s `RangeError`; real-repo `cfg.ts` recursive
  twins drop cross-scope misroutes 7→0). Internal to the call-graph builder — no new MCP tool, no new
  CLI command, surface count unchanged. Dogfooded on the OpenLore repo (e.g. two `cleanup` arrows in
  `startMcpServer`, two `getDiff` arrows in `extractFromDiff` now resolve distinctly) — a handful
  repo-wide, no churn elsewhere.
  Reference: `openspec/changes/add-stable-nested-function-identity/`.

- **`--json` / large CLI output is no longer truncated when piped.** `process.stdout` is asynchronous on
  a pipe (the normal case when an agent or shell captures `openlore … --json`), so a command that wrote a
  large payload and then `process.exit()`ed lost everything past the ~64KB pipe buffer — e.g.
  `openlore review --format json` on a real repo emitted a 100KB briefing that arrived truncated to
  exactly 65536 bytes and failed to parse (it was fine when redirected to a file, where writes are
  synchronous — so the bug only bit the pipe path agents actually use). A new `writeStdout` helper
  (`src/cli/output.ts`) resolves only after the write has flushed; the JSON-emitting CLIs (`review`,
  `coverage-gaps`, `blast-radius`, `impact-certificate`, `working-set`, `spec-store`, `audit`, `enforce`)
  await it before exiting. Found by the full-product dogfood/`--json` purity sweep.

- **HTML inline-script extraction is now truly linear on unterminated `<script>` tags.** A file full of
  unterminated `<script` open tags drove `extractHtmlScripts` into O(N²) — each open tag re-scanned to
  EOF for a close tag that never came — so a large/generated HTML file could stall `analyze` (measured
  ~24s on 100k tags; the existing "no quadratic scan" guard was too small to catch it and intermittently
  flaked CI instead). Once the close-tag search returns "none from here to EOF", no later open tag can
  have one either, so the scan now stops — restoring O(N) (100k tags: ~24s → ~17ms). Found by the
  full-product dogfood/CI pass.

- **Provenance `gh` enrichment can no longer hang or flake CI.** `enrichWithGh` short-circuits to
  the empty map when the path is not a git repository (a non-git dir can have no GitHub remote, so
  there is nothing to enrich), and bounds the `gh pr list` subprocess with a hard 10s timeout. This
  honors the documented "best-effort, never required" contract — a stalled or absent `gh` degrades
  gracefully instead of blocking analyze — and removes a flaky 5s test timeout in CI where the
  graceful-degradation test occasionally spawned a slow `gh` in a remote-less temp dir.

- **Incremental watch now converges with `analyze --force` (substrate correctness).**
  With `--watch-auto`, each save re-resolves the changed file's reverse-dependency
  closure — its direct callers (no longer capped at 10) plus prior non-callers whose
  previously-unresolved calls a newly-added symbol now binds — so the affected call
  graph matches a full re-analyze instead of silently diverging (it was depth-1 only:
  `A→B→C`, edit `C`, callers past the first 10 and newly-resolvable non-callers stayed
  stale until the next `analyze --force`). A bounded per-save work budget
  (`INCREMENTAL_CLOSURE_BUDGET`, default 40) keeps a hub edit light; over-budget or
  unreadable files are marked **explicitly stale** in the graph metadata (freshness
  verdicts over their symbols report non-authoritative, never silently wrong) and
  self-heal as later edits touch them. A full `openlore analyze --force` clears the
  region. Name resolution for duplicate simple names is now deterministic
  (seed-order-independent), so incremental and from-scratch builds agree. The
  call-graph store gains an additive `edges(callee_name)` index (keeps the new
  closure lookups sub-millisecond instead of full table scans) and a
  `busy_timeout` (a watcher save and a concurrent `analyze --force` no longer
  throw `database is locked`). A stale-region freshness downgrade is now labeled
  distinctly (`staleRegion`) and the drift detector no longer reports it as a
  code change — the anchored code is byte-identical and it self-heals.
- **Node-version guard** — launching the CLI under an unsupported Node (<22.5) now
  fails fast with one legible stderr line and the stable exit code 78 (never a
  stack trace), protecting subprocess delegation from a host on Node 20/21. The
  guard runs from a bootstrap module so it evaluates before commander loads.
- **`--json` stream purity** — `verify --json` (and, defensively, `drift`/`decisions`
  `--json`) now keep stdout pure: machine output on stdout, all logs on stderr.
- **`openlore install --no-analyze` next-step** — it skips `init` as well as
  `analyze`, so the old advice "Run `openlore analyze`" failed with "Run `openlore
  init` first." It now advises `openlore init && openlore analyze` (or `openlore
  install` to do it in one step) (#188).
- **No-key error surfaces the `claude-code` provider** — `generate` / `run` without an
  API key previously told the user only to set `ANTHROPIC_API_KEY`/etc., never
  mentioning that the Claude Code CLI (which `openlore doctor` detects) is a no-key
  provider. The error now points to `generation.provider: "claude-code"` (#188).

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v2.1.3...v2.1.4

## [2.1.3] - 2026-06-22

Everything merged since v2.1.2: a batch of new agent-facing capabilities plus a
deep end-to-end hardening and dogfooding pass. The version is read from
`package.json`, so the CLI and the MCP server both report `2.1.3`.

### Added

- **Agent behavioral governance ("panic")** — opt-in, off by default (#175). A
  PreToolUse destabilization guard (`openlore panic-check`), an observe→memory
  feedback loop that feeds behavioral hotspots into `orient`, an optional Gryph
  runtime observer, and an accuracy-validation harness
  (`panic-validate` / `panic-calibrate` / `panic-replay`). Enable per project with
  `openlore setup --panic <mode>` and install the hooks with
  `openlore setup --hooks <format>` (remove them with `--hooks none`).
- **External spec-store binding** — the `spec_store_status` MCP tool (federation
  preset) reports the read-only health of a `.openlore/config.json` `specStore`
  binding and its indexed targets (#178).
- **Working-set context briefing** — the `working_set_context` MCP tool assembles
  one token-budgeted, per-target structural briefing for an active change across
  its spec-store targets (#180).
- **Change-impact certificate** — the `change_impact_certificate` MCP tool and the
  `openlore impact-certificate` CLI certify what a diff touches: the paths it
  newly opens into declared covering surfaces (differential, no LLM), blast
  radius, drifted specs, and the tests to run (#181).
- **Live dependency graph in watch mode** — `watch` now reconciles file creates &
  deletes and keeps `dependency-graph.json` import edges (including inline
  `<script>` and HTML asset edges) fresh incrementally (#173).
- **Pi extension** — marketplace gallery preview image (#174); Windows daemon
  hardening so no console window flashes (#177).

### Changed

- Removed the `get_decisions` MCP tool. ADRs are now surfaced through
  `search_specs` (domain `decisions`) and via `orient`'s ADR matches, which now
  work without an embedding server (#179).
- `.mjs` / `.cjs` / `.mts` / `.cts` files are now recognized as JavaScript /
  TypeScript and included in the call graph and signature index (previously
  silently dropped).
- Panic-state: the on-disk file is the single source of truth for the
  cross-process intervention counter; all writers (MCP server, hook, daemon)
  serialize through one lock.
- Documentation: Windows setup steps in CONTRIBUTING (#176); corrected and guarded
  MCP tool-count references.

### Fixed

End-to-end hardening pass (PR #182), all with regression tests:

- **First run** — `openlore init` and `openlore run` now create `.gitignore` on a
  fresh `git init` repo, so `.openlore/` analysis artifacts (multi-MB lance
  binaries) aren't accidentally committed and don't pollute diff-based tools.
- **MCP no-throw / robustness** — `get_spec` confines its `domain` argument
  (path-traversal fix); `get_file_dependencies` guards a partial dependency-graph
  artifact; `change_impact_certificate` drops non-object surface members and
  `buildLeaseAnchors` never escapes the handler; a malformed `callGraph` is
  normalized instead of crashing graph handlers; large tool results stay valid
  JSON when capped to the byte budget.
- **LLM generation** — all providers tolerate malformed or `usage`-less responses
  (common with OpenAI-compatible gateways) instead of crashing or reporting `$NaN`
  cost.
- **Panic** — fixed a cross-process lost-update on the intervention counter;
  untrusted `panic-state.json` fields are sanitized and a NaN timestamp is treated
  as expired; panic hooks gained an uninstall path and update in place on a format
  change.
- **Multi-repo federation** — a registered repo that throws mid-query is skipped
  with a reason instead of aborting the whole fleet query; tool output no longer
  leaks absolute host paths.
- **CLI** — `verify --json` and `decisions --sync` now exit non-zero on failure
  (they previously reported failure but exited 0, defeating CI gates); `decisions`
  has a top-level error boundary; `openlore view` reports a friendly message on a
  port-in-use, sanitizes errors before logging, and serves a 404 (not 500) for a
  missing graph artifact.

**Full Changelog**: https://github.com/clay-good/OpenLore/compare/v2.1.2...v2.1.3
