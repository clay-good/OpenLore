# Tasks — index source that git tracks in a folder the walker skips by name

## 1. Walker

- [x] 1.1 List tracked paths once per walk with `git ls-files -z` through `gitPathArgs`, compare them with `toRepositoryPath` paths, and admit tracked source under the names above. Test: `file-walker.test.ts`. Done when a tracked `pkg/build/a.ts` is indexed, an untracked `pkg/build/b.js` is not, and a force-added file that `.gitignore` matches is indexed, on macOS, Linux and Windows.
- [x] 1.2 Move every copy of the skip list to the shared function: `file-walker.ts` (`SKIP_DIRECTORIES` and `loadIgnorePatterns`), `mcp-watcher.ts` (`IGNORED_DIR_NAMES`), `service-contract.ts` (`SKIP_DIR`), `env-declaration-scan.ts`, `constants.ts` (`CONFIGURATION_PRUNED`), `project-detector.ts`, `coverage-analyzer.ts`, `test-suggester.ts`, `cold-start-bootstrap.ts` and `preflight/diff.ts`. Done when a test fails if a list decides on its own.

## 2. Answers

- [x] 2.1 Persist the skipped tracked source files (path and reason, at most 10,000, with the omitted count) in the analysis output. Done when the list survives a restart.
- [x] 2.2 Use it in every not-found answer: `analyze_impact`, `get_subgraph`, `trace_execution_path`, `find_path` and `verify_claim`. Done when a symbol in an excluded tracked folder names the folder and the `--include` flag, a symbol in a file with a NUL byte names the file and "binary", and each answer carries exactly one action that the named reason really allows.

## 3. Prove it

- [x] 3.1 Index a fixture that copies repository B's layout. Done when all tracked source files under the build folder are indexed, the missing functions are found, and no untracked output is added.

## Notes on what shipped

- **1.1** `--recurse-submodules` is asked for as well, retried without it if git refuses: a
  superproject lists a submodule as one gitlink path, so without it the committed source under a
  submodule's `build/` was missed in silence. Keys are compared in one Unicode normal form, because
  git's index holds NFC and a macOS disk may hold NFD. The walker tests are not in
  `.github/windows-unit-exclusions.json`, so the Windows job runs them.
- **1.2** Every scan composes its set from the shared module, and `skip-directories.test.ts` fails
  on an array or pattern elsewhere under `src/` naming two of these names. Each scan keeps ITS OWN
  set: the module exists so the names live in one place, not so every scan skips the same tree.
  Flattening them widened test discovery, configuration inspection, project detection, sizing, the
  staleness fallback and contract discovery to the union of all of them. Environment extraction is
  the one deliberate change (it drops `build`, because it reads what the walker yielded).
- **2.2** Also wired into `get_minimal_context`, `get_cluster` and `find_dead_code`, and
  `skipped-source-coverage.test.ts` now fails if a new not-found answer forgets.
  `get_function_body`'s two messages are registered there as out of scope with the reason: that
  answer already read and named the one file it is about.

## What round 3 changed (adversarial review)

- The disclosure named things that are not this repository's source: the spec corpus (prose that
  mentions every symbol name in the system), every pruned dot-directory, and committed build
  artifacts (`.jar`, `Assets.car`). Each is now never-source. `NEVER_SOURCE_DIRECTORIES` claimed
  in its docstring to be the complement of the ambiguous names over every group; that claim is
  now a test, because it was false.
- Only `.gitignore` is lifted for a folder git opened. A glob `excludePatterns` stopped pruning
  such a folder, so the walk entered an output tree the operator had excluded — far enough to
  throw the entry budget at them.
- A `!` entry in `excludePatterns` is consulted as an include, restoring the one cross-layer
  negation the old single ordered matcher provided. A repository `.gitignore` negation no longer
  overrides OpenLore's built-in deny lists: deliberate, and a corpus narrowing in a repository
  that uses the `*` + `!src/**` allowlist idiom (it stops indexing the images and fonts in it).
- The watcher calls the walk's own `listTrackedFiles` instead of running its own `git ls-files`.
  Its copy did not normalize git's NFC keys, refused the whole list for one undecodable name, and
  omitted `--recurse-submodules` — three ways for the index and the live lane to disagree.
- A partial file list is a disclosed state (`'partial'`), not a complete one.
- `skippedSourceNote` says what its bounded lookup did not read, and claims a textual match
  rather than a declaration in a file it never parsed.
- The guards were weaker than they read: the coverage guard saw only `error:` on one line (it
  found two more unwired answers once widened), the skip-list guard looked a claim up instead of
  counting it, and the published-exclusions check ran in one direction.

## What rounds 4 to 9 changed (adversarial review)

- Compiled output cannot be told from hand-written source by its name. Two heuristics were built
  and both reverted, because each hid hand-written source in silence: a project's declared output
  folder (it swallowed a hand-written `build/deploy.ts`) and a basename twin in `src/` (it swallowed
  `bin/cli.js` because an unrelated `src/cli.ts` existed). The rule that stands reads only a signal
  the generator itself wrote: a `.map` committed beside the file, or a `.min.*` name. Committed
  output carrying neither is indexed, and the receipt makes that visible and one exclusion reverses
  it.
- A file the admit lane rejects is still recorded as skipped tracked source, so a rule that keeps
  a committed file out can never produce a bare "no such symbol". The open-folder lane had no such
  record: `recordSkippedTrackedSource` was only reachable from the closed-folder path.
- The walk and the watcher share one predicate (`isAdmissibleTrackedSource`) and one listing
  ceiling, so they cannot disagree about one file. The watcher also applies the walk's
  ambiguous-name rule, which it did not.
- Whether a repository exists is decided from disk (`hasGitEntryAtOrAbove`), not from git's
  message text: that text is translated, and a work tree with a pruned gitdir shares it with a
  directory holding no repository at all. A submodule subtree on disk and absent from the list
  makes the list partial, because `--recurse-submodules` exits 0 and omits an uninitialized one.
- The receipt is persisted in `skipped-source.json`, the walk's own record. The first `orient`
  wiring read `repo-structure.json`, which does not carry the walk summary at all: the note could
  never fire in the field, and its test was green against a hand-written file. Found by running
  the real CLI, not by any test.
- The receipt names each opened folder and its own count — the deepest opened folder a file sits
  under — rather than one folder and a total, and `orient` carries it, so the agent sees the cost
  too. It is registered as a non-disclosure field: it says what the corpus holds, not what is
  missing from it.
- Every answer carries exactly one action, and the action matches the cause. `gitignore` no longer
  offers `includePatterns`, which cannot lift the repository's own `.gitignore` from the restricted
  config lane; it offers `openlore analyze --include <path>`, which can. A reason no setting lifts
  offers what the cause allows: read the file, change the rule that denied it, grant the access.
- The reader admits everything the walk writes (`generated`), names only tails that could be a
  declaration, and never offers a name that source holds as syntax or a built-in type.
- `.git` is a skipped filename: a linked worktree's `.git` pointer file was being indexed as
  source.

## What round 10 changed (adversarial review and dogfooding)

A read of the round-9 commit and a run of the real CLI on fixture repositories, in parallel.

- A generator signal ONE DIRECTORY deeper still put a file in neither lane. The round-9 net was
  in the file branch; the directory branch prunes a subtree of an opened folder that leads to no
  admissible tracked file, and its comment "nothing is hidden by this" stopped being true the day
  the generator-signal rule was written.
- `generated` was a false reason for those files: no built-in rule matches `levels.ts` or any
  folder above it — a DIFFERENT file beside it is the cause. They have their own code,
  `generator-signal`, and a sentence that names the committed source map.
- The one action was chosen by preferring a SETTING whenever any named file contributed one, so a
  `.gitignore` hit beside an `excludePatterns` hit ended in "Add it to the index with
  `includePatterns`" — undoing the round-9 fix the moment a second file was named.
- A newly added `includePatterns` entry does not invalidate the analysis cache, so an agent that
  followed the advice and re-ran `openlore analyze` was told "Files analyzed: 2" and got the
  identical answer back. The action now names `--reanalyze`. Adding an EXCLUSION does take effect
  on a plain run, which is what made the asymmetry so easy to miss.
- A tracked file under `dist/` was neither indexed nor nameable: `dist` is not a name git may
  overrule, so the walk is right not to open it, but it was also on the never-NAMED list. It is
  the most common committed-build-output layout in a JavaScript repository. The generated-output
  names are now the one never-source group a disclosure may name; a dependency tree and the spec
  corpus stay silent.
- The receipt's 64-folder cap was reader-side only and silent. The writer caps too, both sides
  count what they dropped, and the statement says how many it did not list.
- `--exclude` was reported as "a configured exclusion (`excludePatterns`)" — the operator grepped
  their config and found an empty array. The answer names both sources.
- The folder record's path shape was weaker than the file record's: it accepted an absolute path
  and a `..` climb, so a hand-edited artifact could have `orient` assert `/etc/passwd` as a folder
  git opened. One rule now, shared.
- `orient` on the terminal dropped the receipt the JSON caller gets — in the one case where it
  matters most, a compiled copy ranked above `src/`. The hook moment deliberately does NOT carry
  it: it is provenance, not a finding, and it is not new on every prompt.
- Found and left out of scope, each real: a deleted `skipped-source.json` is not restored by a
  cache-hit `analyze` (the index keeps serving admitted content while the disclosure is gone), and
  one FIFO anywhere in the tree hangs `openlore search` indefinitely — reproduced in `src/` on a
  repository with no build folders, so it predates this change.

## What round 11 changed (adversarial review)

Round 10's two headline fixes each left a false statement behind.

- Round 10 replaced a wrong remedy with a false locator. "Read the reason beside each file: it
  names what would include that one" is false twice: the reason names the CAUSE, and `binary` has
  no includer at all — so in that shape the answer carried none of the three actions a finding may
  lead to. Several different remedies are now LISTED, each true of the file it came from.
- Naming `dist/` made every not-found answer in a repository that commits one a standing
  advisory: "OpenLore skipped 500 source files git tracks … Add those files to the index with
  `includePatterns`" — compiled output called source, the compiled-twin inversion as advice, and
  identical on every call where the rule is to say nothing unless something is new. Such a record
  is now named on a TEXT HIT, which is what naming it was for, and left out of the aggregate. This
  repository's own source is also read FIRST, because 310 committed chunks filled the 300-file
  lookup and crowded out the one record that was real source.
- The `orient` sentence is bounded like the analyze line the same round bounded: 64 folders was a
  1,500-character line charged against the token budget and absent from the trim order, so no
  function could give those tokens back.
- A tracked file that is a symbolic link out of the repository was in neither lane. All three
  directory-loop symlink branches record; the two FILE branches did not, so the sentence written
  for them was unreachable for the only shape with a real path to index.
- The new spec scenario was false of the implementation: with nothing else tracked under `out/`
  the folder is never opened and the reason is `directory:out`, which is the phrasing the
  scenario forbids. Its GIVEN now opens the folder.
- Two tests were the only guard for a claim and could not fail it: the `dist/` test asserted the
  opened-folder receipt under a comment about dependency trees, in a fixture with no dependency
  tree; the remedy test built only the benign pair, where the sentence was already false for both
  files. Both now assert the claim they describe.

Left as it stands, with reasons: the `maxFiles` truncation names no file on the agent path (the
operator is told at analyze time, the default cap is 100,000, and it predates this change), and
`processFile`'s read-error catch records no name (reachable only through a race or `EIO`).

## What round 12 changed (adversarial review)

Round 11's own two fixes each left a false statement, in the same places.

- Listing the remedies pooled them without attribution: three named files produced three bare
  "it"s with no referent, the first true of the first file and false of the other two, and the
  deleted guard's string ("Add it to `includePatterns`" beside a `.gitignore` hit) was back
  verbatim. Each remedy now rides INSIDE its own file's parenthesis, so it cannot be read as
  advice about another file. What is left in the tail is the one fact a setting's name does not
  carry: a newly added include applies on the next `--reanalyze`.
- Leaving generated-output records out of the aggregate traded a false advisory for a silent
  bound. A repository whose only skipped records are under `dist/`, with the symbol really in
  record 351, answered with nothing at all. Those records now get their own clause, in words that
  are true of them, and the no-hit early return is not taken while any is unopened.
- `symlink:unresolvable` and `symlink:not-a-regular-file` are written by the entry CLASSIFIER, not
  by the file loop: a symlink dirent reports `DT_LNK`, so a dangling link is decided by the `stat`
  above and never reaches the branches round 11 fixed. Round 11's line was dead for the very case
  it documented. Both classifier branches now record.
- One path-separator rule for the generated-output test, as the module screens the artifact as
  hostile everywhere else.

Left as it stands, deliberately: `report.omitted` and `refusedRecords` carry no paths, so
generated-output records inside them are still counted in the aggregate. Reachable only above the
writer's 10,000-record cap. Recorded rather than fixed, because fixing it means putting a second
counter in the artifact for a case no repository in the benchmark reaches.

## What round 13 changed (adversarial review)

The clause round 12 added rode on one no-hit branch of three, and the sentence in front of it was
a claim the module cannot make.

- `No file in the index declares it.` is a declaration-level negative over the whole index, from a
  function that has read ONE artifact and never opened the index, the call graph or a node list —
  and at one caller it is reached while the symbol IS indexed, under a different file than the one
  asked about. The clause now stands alone.
- The `read === 0` and `partial` returns dropped the generated-output clause, so the silent bound
  round 12 closed was still there one branch over, reachable from a real walk.
- A tracked path that is a pipe, socket or device reached DIRECTLY was in neither lane: the branch
  for it sat under the `isSymlink` gate, so a `src/pipe.ts` replaced on disk by a FIFO fell past
  both of the walk's lists with no record of any kind — not even a per-reason count. It has its
  own reason code now, and the branch is outside the gate.
- A record the lookup can never read — a pipe, or any symbolic link, since `readFileConfined`
  opens with `O_NOFOLLOW` — was counted as "could not examine … Re-run `openlore analyze`", a
  standing finding on every answer in the repository whose one action rewrote the identical
  record. Such a path is NAMED with what is wrong with it instead, because that is the whole
  answer about it.
- The two symlink reasons rendered a `why` that was false of each ("a link the walk does not
  follow" — the walk followed it, and that is what failed) and an action that cannot work ("index
  its real path" — there is no file at the end of it). Each has its own sentence.
- `isUnderGeneratedOutput` split on `\` as well as `/`, so a file literally named `dist\a.ts` — a
  legal POSIX filename — was reclassified as build output and counted in no lane. One separator,
  the one `toRepositoryPath` writes.
- The replaced test guard counted the per-file separator, which cannot see loose prose appended to
  the tail — the class it replaced. The tail is now asserted to be one of exactly two shapes.

## What round 14 changed (adversarial review, two reviewers)

Two reviewers converged independently on the same headline defect, each proving it end to end.

- **The one remedy the answer offered did not work in the normal case.** `config.analysis.includePatterns`
  reaches the walk as `restrictedIncludePatterns`, and the restricted lane is gated on the
  repository's own ignore files. A committed build folder is force-added precisely BECAUSE it is
  gitignored — so for this feature's headline shape the key matched no files: with `dist/` in
  `.gitignore`, `includePatterns: ["dist/hand.ts"]` plus `--reanalyze` printed `Include pattern(s)
  matched no files` and the identical answer came back, while `--include dist/hand.ts` indexed it.
  Round 9 had already found this for `gitignore` and fixed only that one reason. The key is now
  offered by NO reason: every remedy is the trusted-lane flag, or an action naming the rule that
  really denied the file. The `--reanalyze` tail went with the key — the flag enters the analysis
  fingerprint, so it takes effect in the command that carries it, and the sentence was telling the
  agent a no-op was expected.
- **A fourteenth neither-lane path.** The record for a pipe or a dangling link names the entry's
  OWN path. When the path git tracks as a DIRECTORY is a pipe, a regular file or a broken link on
  disk, the entry never reaches the directory loop, so the only call that names a pruned SUBTREE
  was never made: every tracked file beneath it was in neither lane, with a per-reason count
  claiming one file. The asymmetry was visible one `continue` apart — `symlink:outside-root` used
  the subtree call and always named its files.
- That subtree has its own reason, because the file named is not itself the pipe: its parent is.
  "It is not a regular file on disk now" was false of it, and the remedy is to restore the
  directory, not the file.
- **A record for a file OpenLore had read.** A real directory reachable both directly and through
  a link that sorts earlier is indexed under the LINK's path; the real path was then recorded as
  skipped tracked source. The sentence said OpenLore could not read a file it had just read, on
  every unfound name in the repository, with an action that is a no-op — and at one caller it
  fired while the symbol WAS in the graph. The content is in the corpus, so it is counted now,
  not named.
- `symlink:outside-root` offered "index its real path instead of the link", which is impossible by
  construction: confinement is checked against the real path, so no setting admits a target
  outside the repository. And "a link the walk does not follow" was false — `realpath` succeeded;
  confinement refused it. Its own sentence now.
- `protected-pattern` told the operator to change `protectedExcludePatterns`, which is not a
  configuration key: the list is computed per run from `--output` and the spec directory. Reachable
  with an operator-chosen `--output` inside their own source tree. It names that instead.
- **A disclosure gate that was strictly weaker where its own argument was strongest.** `partial`
  is disclosed unconditionally, because a name missing from the list is a name the disclosure
  cannot write. With NO list every name is missing — yet that was gated on having pruned an
  ambiguous folder, so a repository with a force-added source file and no `build/` anywhere
  disclosed nothing of any kind. Both codes mean a repository is present and its list could not be
  read; a directory holding no repository is a separate code, decided from disk, and stays silent.

Test quality, from the second reviewer, each proven by removing the rule and watching the suite
stay green:

- "Keeps every scan … skipping exactly what it skipped before" pinned 2 of 9 sets. Deleting
  `['dist','build','out','target']` from the auto-init SIZING set — so the size estimate counts
  every build-output file and can fire background auto-init on a repository too big for it — left
  all 67 tests of that file and the cold-start suite green. All nine are pinned now.
- The `WATCHER_IGNORED_DIRECTORIES` docstring said four ambiguous names are absent so a file
  created under `android/` keeps being watched. The new rule in `isIgnoredRelPath` ignores them
  anyway, which is what makes the two lanes agree — the docstring described the set, not the
  watcher.
- The extensionless-binary guard, which stops a committed `bin/tool` being named to an agent as
  source, had no test: the binary test uses `weird.ts`, which has an extension.
- `submoduleSubtreeMissing` — the requirement's own second sentence — appeared in no test.
- "The file cap SHALL still apply" had no test inside a folder git opened, nor did `filePolicies`.
- `indexMissing`, a new agent-facing field, was in neither completeness registry.

## What round 15 changed (adversarial review of round 14 itself)

A fix round is where the next defect lives. All three of round 14's own code changes were wrong at
an edge, each proven with the real CLI.

- **The regular file.** Round 14's commit message claims the new subtree record covers "a pipe, a
  regular file or a broken link", and the reason's own sentence enumerates a regular file. It did
  not: a regular file — or a link resolving to one — sets `isFile`, so the entry goes to the FILE
  loop, which names no subtree. A tracked `build/` replaced on disk by a text file left
  `build/hand.ts` in neither lane, with no record of any kind. The one shape the new sentence
  named by name was the one it could not produce.
- **A conditional premise, an unconditional fix.** "This directory's files are in the corpus
  already, under the path the walk met first" is not always true. The first path is a DIFFERENT
  repository path, so the file-level rules ran against it — and `.gitignore` is lifted only for a
  path git tracks. With `hand.ts` in `.gitignore` and `build/hand.ts` force-added, the file is
  rejected as `gitignore` under `alink/` (git does not track that path, so the record is dropped)
  and merely counted under `build/`: not indexed, not nameable, found nowhere in the analysis.
  The walk now asks whether each file really arrived, by remembering which repository path it
  entered each directory by, and names only the ones that did not.
- **A sentence that outlived its gate.** Removing `&& prunedAmbiguousDirectory` left the sentence
  saying "and skipped at least one folder whose name it could have overruled", with `build/`,
  `out/` and `android/` named in it — false in a repository holding no such folder, on every
  answer it gives there. The deleted comment had predicted exactly this. The disclosure stays
  unconditional and the claim is gone; `prunedAmbiguousDirectory` went with it rather than
  remaining as state nothing reads.
- The generic `symlink:` sentence was left attached to `symlink:already-visited`, which is the one
  reason it is false of: the walk followed that link and indexed its siblings. Its own sentence
  now, and it is not in the unreadable-by-design lane — the path is an ordinary file the lookup
  opens, so reading its text is how the name is found.
- The stale `generator-signal` comment still said `includePatterns` lifts it, and `const tail = ''`
  was dead. Both gone.

## What round 16 changed (dogfood verification on real repository shapes)

A second reviewer built the CLI at this branch and at the change's own parent and ran both over
OpenLore itself and over Gradle/Android, Rust, monorepo, React-Native, Rails and submodule shapes.
No regression: no file that used to be indexed is missing anywhere, every count moved up or stayed
equal, OpenLore's own digests are byte-identical, and timing is not slower (19.4 s vs 19.8 s on the
controlled pair; a 12,177-file corpus indexed in less wall time than the baseline's smaller one).
The artifact is valid, bounded, survives a second analyze, a `--reanalyze` and a cache hit, and a
stale record is dropped. What the runs DID find:

- **Advice on provenance, wrong where it fires most.** The opened-folder receipt ended in "exclude
  the folder if its contents are output" — on every `analyze` and every `orient` answer. `bin/` is
  tracked in every Rails repository and `android/` and `ios/` hold all the native source of a
  React Native or Flutter app, so an agent was told, on every single answer, to consider dropping
  the repository's own hand-written code. The line is provenance; a finding carries exactly one
  action and provenance carries none. The advice is gone and the fact stays.
- **One half of the generator signal was unnameable.** `out/bundle.js` beside a committed map was
  named as skipped; `out/vendor.min.js` could be named by nothing, because `.min.js` is in
  `SKIP_EXTENSIONS` and the recorder screens on the source-path rule. One signal, two outcomes,
  and a hole in "a committed file the walk refused is nameable". The four minified/bundled
  extensions are allowed past that screen now — a bundle is code a declaration can be read out
  of. A lock file, an archive, an image and a source map still are not: naming one would answer
  an agent with a file no declaration lives in, and the map is the signal, not the file.
- **A refused record was reported as a bounded one.** A record the READER refused — a reason code
  the walk does not write — was added to the "not looked at (the lookup is bounded)" count. Two
  different facts with two different remedies in one number, so a hand-edited artifact made the
  answer claim the lookup was bounded when it was not. Each has its own clause now, and
  `refusedRecordsNote` no longer offers to rewrite a record for a file that is merely too big.
- The `partial` branch still named `build/`, `out/` and `android/` — the claim round 15 deleted
  from its sibling, hedged with "may have been". "May" hedges the skipping, not the existence of
  the folder. Gone.

Considered and deliberately NOT changed:

- **The generated-output clause on every answer in a repository that commits over 300 files under
  `dist/`.** It is exact ("N further files git tracks under a generated-output folder were not
  looked at, so this answer says nothing about them") and it names a real bound. Both suggested
  fixes make it worse: suppressing it when no real-source record went unread restores exactly the
  silence round 12 closed, and giving the lane its own budget doubles the lookup ceiling the bound
  exists to hold. A standing true disclosure of a bound is what the north star asks for.
- **A rejected `admittedDirectories` entry still counts toward "N more this answer did not list".**
  A rejected entry is unparseable input rather than evidence a folder exists, so an edited artifact
  can move that number. Kept, because the walk's own writer never emits one — in the field only
  the cap fires — and a corrupted record of a real folder is a gap worth counting. No path from a
  rejected entry reaches the sentence, which is the part that must hold, and a test now pins it.
- The CLI `search` surface does not cite the record, while every MCP tool does. Out of scope: this
  change wires the record into the not-found answers the spec delta names, and `search` has no
  not-found answer of that shape.

## What round 17 changed (final adversarial pass)

- **A seventeenth neither-lane path, and the one the last round could not prove.**
  `normalizeRepositoryKey` normalizes Unicode form, never case. On a case-insensitive filesystem
  the index may hold `Build/hand.ts` while the disk spells the folder `build`, and `git status` is
  clean because git sees the file as present. The disk name is what pruned the folder and what the
  subtree prefix is built from, so the exact prefix scan named nothing: not indexed, not recorded,
  no count, and `orient` answered with generic next steps. The scan now retries case-insensitively
  when the exact one names nothing — disclosure only, nothing about what gets indexed changes.
- That record needed its own reason, because the remedy every folder reason offers is a no-op for
  it: an include pattern is matched against the path the walk built from the DISK, so
  `--include Build/hand.ts` — the path the record names, and the only one git tracks — printed
  `Include pattern(s) matched no files` while `--include build/hand.ts` indexed the file. Its
  action is to make the two spellings agree.
- **Round 16's own fix reached one of the two recorder lanes.** The per-file call got the bundle
  rule; `trackedSourceSorted` — the only input to the pruned-subtree scan, which every pruned
  directory uses — kept filtering with the index rule. So `out/vendor.min.js` inside an OPENED
  folder was named while the same file under a pruned `dist/` or one level deeper was named by
  nothing: the same generator signal with two outcomes, which is the sentence round 16 wrote the
  fix for, and `dist/` committing minified bundles is the most common shape there is. One shared
  `isNameableTrackedSource` now, because two lanes disagreeing about one file is how this change's
  bugs have arrived four times.
- **A regression round 16 introduced.** Narrowing `refusedRecordsNote` (its old tail offered to
  rewrite the record, a no-op for a file that is merely too big) left the one shape that reads a
  record and opens nothing carrying NO action at all — the defect rounds 11 and 13 each named. The
  bounded-lookup action is one constant now, said by both shapes that rest on that bound.
- Round 16's own record was false of the repository: it said the advice rode on "every `analyze`
  and every `orient` answer" and is now gone, but only the `orient` surface changed. The CLI line
  keeps its advice deliberately — it is read by an operator, in a run they started, where
  `--exclude <folder>` is a visible and reversible choice, not a standing instruction to an agent
  — and the commit message's claim should have said so.
- The `orient` line also lost a FACT with the advice: that a committed build artifact in one of
  those folders is indexed too. That is the part an agent can use, since a compiled twin may
  outrank the `src/` file it was built from. Restored, without the recommendation.
- A dead branch in `skippedSourceNote` would, if it ever fired, have called a record the READER
  refused one the lookup ran out of budget for — the conflation this round's sibling split apart.
  Deleted. And `deepestOpenedFolder`'s docstring justified itself by advice this change deleted.

## What round 18 changed (convergence review of round 17)

Round 17's headline fix works; both of the things it did BESIDES that were defects, each proven by
reverting the exact rule.

- **The widening silenced this feature's own headline case.** Sharing the naming rule with the
  pruned-subtree lane made every committed `.min.js` a record, and in a repository that commits a
  built `dist/` those bundles filled the whole 10,000-record cap: measured at 10,050 committed
  bundles, the one force-added hand-written file had NO record and the answer about it was an
  aggregate. Reverting the one-line widening restored it. Generator-written records now hold a
  share of the budget (2,000 of 10,000) and may not displace the repository's own source.
- The same crowd-out happened at the 300-file lookup bound, without reaching the record cap, when
  the bundles sat OUTSIDE a generated-output folder: the reader keyed that lane on the folder name
  alone. 350 committed `static/js/*.min.js` spent the whole budget, pushed the hand-written file
  out of the records the answer reads, and were then counted as "source files git tracks" with
  advice to index them — the compiled-twin inversion and the standing false advisory round 11
  removed for `dist/`, back one folder name over. A generator signs a file by its own name too,
  and the two halves now live in one function both the walk and the reader call.
- Records the WALK could not keep were counted in the wrong lane as well: one counter reported a
  thousand bundles past their budget as "further such files" — further source files git tracks.
  Its own count now, in its own clause.
- **The case retry cost 20× the walk time on every repository.** It was gated on the exact prefix
  scan naming nothing, which is the NORMAL case for a pruned directory, so it ran for every
  `node_modules/`, `coverage/` and untracked `dist/` — an O(n) scan with an allocation per tracked
  path, finding nothing. Measured on a 1,500-package monorepo shape: 42 s against 2.7 s with it
  disabled, ~95% of the walk. It is gated on a one-time filesystem case-fold probe now, and uses a
  binary search over an array lowercased once per walk, as the exact lane does.
- **And it named a file the index DOES hold.** Round 17's comment claimed the shape cannot arise on
  a case-sensitive filesystem; that is exactly where two sibling folders differing only in case
  coexist, so the lowercase prefix matched a file under the OTHER folder — in the graph, with git
  and the disk agreeing — and the answer said OpenLore could not find it, with a no-op action.
  On a case-sensitive volume the same file was also recorded TWICE. The probe makes the shape
  unreachable; an already-indexed check and one-record-per-path are the second and third locks.

Not guarded by a test, deliberately: the probe gate and the per-path dedupe cannot be made to fail
on a case-insensitive filesystem, which is the only kind CI runs on — the gate's value is the
measured walk time above, and the dedupe is defence for a shape the gate now blocks. A test that
passes with its rule removed pins nothing, so two such tests were written, proven vacuous, and
deleted rather than left to look like cover.


## Round 19: the case difference one level down, and a probe that answered too early

- **The case difference in the FILE's own basename, inside a folder the walk OPENED, had no lane at
  all.** Round 17 and 18 handled it for a FOLDER, in the pruned-subtree lane. With the folder
  opened and the difference in the basename — a case-only rename on a case-folding checkout, the
  ordinary way it happens — the walk builds `build/hand.ts` from the disk while git tracks
  `build/Hand.ts`: the tracked lookup misses, so the `.gitignore` line is not lifted (the file is
  not indexed) and the record is refused at the same check. The pruned-subtree retry never sees it,
  because the folder was opened and so is never scanned. That is the bare "no such symbol" this
  change exists to remove, on this change's own headline shape — force-added source in a gitignored
  build folder. The key is now looked up case-folded, and the file is named under git's spelling.
  Nothing about what is INDEXED changed, as at the folder level.
- Named only on EXACTLY ONE fold match. git's index can hold `build/Hand.ts` and `build/HAND.ts`
  while a case-folding checkout has one file; either could be the file the walk met, so naming one
  would be a sentence about a file nothing looked at, with a rename remedy pointing at the wrong
  path. Both are reachable (`git update-index --cacheinfo`), so this guard carries a test that
  fails with the rule removed.
- **One `stat` error turned round 17's fix off for the whole repository.** The case-fold probe
  answered `false` on the first failure of any kind, and a `stat` fails for reasons that say
  nothing about case folding: a tracked file deleted from the work tree, a dangling tracked
  symlink, EACCES. One stale tracked path sorting first put the committed source file back in
  NEITHER lane — proven on two fixtures differing only by `rm` of one tracked file. A failing
  candidate is passed over now, which on a genuinely case-sensitive filesystem costs at most 32
  failed stats once per walk.
- **The generated clause claimed provenance it never checked.** Round 18 wrote "N further files git
  tracks that a generator wrote". The lane is keyed on a folder name or a filename suffix and the
  files were never opened — a hand-written file in a committed `dist/` is in that count, and it is
  the case these records were added for. It now claims only what is known: their name, or a folder
  above them, matches a built-in generated-output rule.
- Two smaller repairs found in the same pass: `RepositoryMapSummary` and the mapper's own summary
  type did not declare `omittedGeneratorWritten`, which survived only because the object is passed
  by reference; and a path reaching the recorder twice while over budget raised the omitted count
  twice, making the sentence about unexamined files larger than the number of files it stood for.

## Round 20: a probe that read the opposite of the evidence, and a cap nothing recorded

- **The case-fold probe treated proof of case SENSITIVITY as proof of folding.** It stated a
  tracked file's basename in the other case and read a successful `stat` as "this filesystem
  folds". But an untracked file at the flipped name is a thing only a case-SENSITIVE filesystem
  can hold, so the one piece of positive evidence for case sensitivity switched the fold lane on
  where the shape it guards cannot exist. Two sibling folders one fold apart then let the
  lowercase prefix scan name files under the OTHER folder: a committed file whose spelling git and
  the disk agree on was reported as a file the index does not hold, and the fold lane won the
  per-path race — replacing the true `gitignore` reason, whose `--include` remedy works, with one
  whose `git mv` action does nothing. Both names are `stat`ed now and compared by device and
  inode: equal is one file under two names, different is two files and the opposite answer.
- **A record could name a file the index holds**, because each lane asked whether a file was
  indexed YET and entries are walked in collation order. Asked once now, of the finished corpus:
  a path the index holds is never a path the index does not hold. With the probe fixed the shape
  is unreachable, so this carries no test of its own — it is the invariant stated where it cannot
  be out of order, not cover.
- **git's INDEX can hold two paths that fold to one name**, with a clean work tree: a case-only
  rename committed on a case-sensitive machine leaves both entries, and a case-folding checkout
  then has one file. The walk indexes the spelling on disk, never meets the other, and no skip
  fires for it — neither lane. A sweep of the finished corpus names it.
- **The `maxFiles` cap was disclosed only as live CLI output.** Nothing in `.openlore/analysis/`
  recorded it, so a later not-found answer could neither name the files past the cap nor say the
  corpus is partial: a truncated graph was presented as a small, complete repository. The receipt
  rides in this change's own artifact now (`corpusTruncated`), which every not-found path already
  reads, and the answer says the index holds only part of the repository.

Found in the same round and NOT fixed here, as it belongs to a different rule: the walk's ignore
matcher is built with the `ignore` package default `ignorecase: true`, so on a case-sensitive
filesystem a `.gitignore` pattern whose case differs from a real path (`a/X.TS` against a tracked
`a/x.ts`) removes committed source from the index that `git check-ignore` does not ignore — and
the record then says an ignore file excludes it. That is the ignore matcher disagreeing with git,
not this change's lanes; fixing it means honouring `core.ignorecase` across every ignore lane in
the walk, which is its own change with its own blast radius.

## Round 21: an answer only when the answer is certain

- **The probe gave up on paths that were not there.** It tried the first 32 tracked paths and
  stopped. A sparse checkout has tracked paths that are not in the work tree with a clean
  `git status`; 32 of those at the head of the list spent the whole budget, the probe said "does
  not fold", and every fold lane went quiet on a filesystem that folds — this change's headline
  shape back in neither lane. A path that is not on disk now answers nothing instead of answering
  wrongly, and `.git` is asked first, so the question is usually settled in three syscalls with no
  tracked file at all.
- **One inode under two names is not only what folding looks like.** A hard link, or a
  bind-mounted alias, gives the same equality with no folding, and reading it as folding ran three
  lanes whose shape cannot exist there. Folding also means the flipped spelling is not an entry of
  its own in the parent, which a hard link is, so the parent is read before the answer is given.
  Not covered by a test: with `.git` answering first, the shape needs a linked worktree whose
  `.git` FILE is hard-linked under the flipped name, and even then the wrong verdict produced no
  wrong record in any layout tried — so a test would pin the verdict through no observable
  behaviour. The guard stays because every fold lane rests on that inference being sound.
- **`corpusTruncated` called a COMPLETE corpus partial.** Two of the three sites that mark
  truncation are budgets running out past a full corpus — the post-cap probe and the entry budget
  — where no admissible file was ever denied: 10,600 empty directories after a filled 2-file cap
  reach it with every file in the repository indexed, and the sentence said "the index holds only
  part of this repository". The two causes have their own sentences now; the second says it did not
  assess whether anything lies past that point. (`markTruncated`'s docstring claimed one call
  site. It has three.)
- **The whole-index disclosure was suppressed by the name.** `skippedSourceNote` returned before
  reading the artifact whenever every name asked was too short or too common to scan for — `init`,
  `index`, `map`, `get`, `error`. A provably partial index then answered a bare "not found" for an
  ordinary function name. The facts that do not depend on the name — the cap, git's unreadable or
  partial list, an unreadable record — now have their own path, sharing the same sentences.
- **Round 20's fold-twin sweep is removed.** It named the second spelling git's index holds of a
  file whose content IS indexed and whose symbol IS in the graph, so "a source file git tracks that
  the index does not hold" was false of it — and because the artifact persists, that sentence rode
  on every not-found answer in the repository, which "nothing new means nothing said" forbids.
  This change's own rule already settles it: content already indexed under another path is not
  named as skipped. The invariant is not breached by a path whose content is in the graph.

## Round 22: the fold twin that is a different file

- **Round 21 removed the fold-twin record for the wrong reason.** Its justification — the content
  is indexed under the other spelling — holds only when both index entries point at the same blob.
  A repository authored where case matters holds `src/Thing.ts` and `src/thing.ts` as two DIFFERENT
  files; checked out where case folds, one of them is on disk. The walk indexes that one, never
  meets the other, and no skip fires: a whole file's committed content absent from the index with
  nothing said about it. It has its own reason now (`case-collides-in-index`) whose sentence says
  what is true — git tracks two names, this filesystem holds one file, so what is committed under
  this spelling is in no file the walk could open — with a remedy that works (`git show`, then
  names differing by more than case). The two index blobs are compared first, in one bounded
  `git ls-files -s` asked only when a collision exists, so the same-blob case stays silent: a
  record there would be the standing falsehood round 21 removed. When git cannot answer, the record
  is written — an unexamined gap is worse than a redundant sentence. The record is also kept OUT of
  the text lookup: on a folding filesystem that path opens the OTHER file, so a hit would say this
  file's text contains the name when the text belongs to the file already indexed.
- Round 20's comment claiming two tracked paths folding to one key is a case-sensitive
  filesystem's sibling pair was false: git's index holds both spellings whatever the filesystem.
  Corrected where it stood.
- **The whole-index disclosure said only two of the facts it holds.** Round 21 moved the cap and
  the git-listing state onto the name-independent path and left the rest behind, so a query for
  `init` or `index` got a bare "not found" while OpenLore was holding an unreadable tracked file
  and a record it had refused. Those two clauses are shared with the lookup path now, from one
  builder each, and a test pins that the two paths produce the same sentence for one artifact.
  Deliberately NOT moved: the count of records held and never opened. That is a property of the
  QUESTION — the name cannot be searched for — not of the index, so it would be the same sentence
  on every reply in any repository with a skipped record, and for a selector its stated reason
  would be false.
- The unreadable-record sentence claimed a name was asked when none was. Its own wording on that
  path: the answer cannot say WHICH source files the index does not hold.
- **`truncatedUnassessed` was not reset between walks.** The accumulators are reset so one walker
  can be re-used, and this flag was not among them: a walk that really did deny a file inherited
  "nothing was denied" from the walk before it, which is the harmful direction — a truncated index
  described as whole. Every production caller builds a fresh walker, so it was latent; the reset
  block exists precisely so re-use is safe.

## Round 23: comparing the right two things

- **The blob comparison asked the wrong question.** It compared the two index entries to each
  other, when what matters is whether the bytes git has for a path are the bytes the walk READ —
  and the walk reads the work tree. Whenever the one file on disk held the other spelling's content
  (a dirty work tree, a half-resolved collision, an editor save), the answer named the file whose
  content IS in the graph and sent the agent to `git show` for bytes it already had, while the
  spelling whose content really was absent got nothing. The comparison is against the bytes on
  disk now: free when the work tree matches git for that path, and otherwise hashed the way git
  would hash it there (`--path`, so `core.autocrlf` or a clean filter cannot make a present file
  look missing).
- **A conflicted path decided the answer by stage order.** `git ls-files -s` emits stages 1, 2 and
  3 for a conflict and no stage 0, and the parse kept the last one — an arbitrary side of the
  merge. Whether a real gap was disclosed depended on which side that was. Stage 0 only now, so a
  conflicted path has no entry and is recorded rather than compared against a guess.
- **The collision cap dropped what it could not examine.** It broke out of the loop: the
  collisions past it were in neither lane with no count either, and a repository whose first 64
  collisions are harmless — the same content under both names — spent the whole budget before
  reaching the one that was not. Past the cap they are COUNTED now, so the "further files git
  tracks" clause fires, and the cap is 1,000 rather than 64. Found while fixing it: the summary
  emitted the skipped-source block only when a file was NAMED, so a walk that named none and
  counted some said nothing at all — the counts are disclosure too, and they are emitted on their
  own.
- **The unreadable-file sentence repeated its whole explanation once per file.** Eight collisions
  meant eight copies of the same ~300 characters, on every not-found answer in the repository, for
  every name — the standing noise this module refuses for other counts. Grouped by reason now:
  every path still named, the explanation and the remedy once per group.

### Round 24 — what the previous round's fix still got wrong

- **A comparison git refuses to make.** The collision check read the index entry as the bytes on
  disk whenever git reported the path unmodified. Two cases where that is not what a reader gets:
  a `120000` entry holds the LINK TEXT, and `--assume-unchanged` / `--skip-worktree` make git
  report "unmodified" without looking. Both passed over the one real gap as settled. The entry is
  now used only for a regular file that git itself compares (`ls-files -v` first letter `H`,
  `diff-files` clean); everything else is hashed from disk.
- **One spawn per collision.** `git hash-object` ran once per pair (15 s on a repository with
  1,000 of them). Replaced by `bytesWalkedAt`: one `ls-files -s` / `diff-files` / `ls-files -v`
  per `GIT_PATHSPEC_CHUNK` paths, then one batched `hash-object` for the rest.
- **A disclosure whose whole content is a number was dropped on read.** The reader's
  "nothing to disclose" guard was written when only named files were disclosure, so the one shape
  the caps produce — counts and no file — was read as silence and every answer in that repository
  went back to claiming nothing was missing.
- **An unexamined collision was counted as a skipped source file.** Folded into `omitted`, 1,001
  collisions that all hold the same content under both names — where nothing is missing — were
  reported as source files git tracks that the answer did not look at. Whether anything is missing
  under them was never established, so they carry their own count
  (`collisionsNotExamined`) and their own sentence.
- **A singular sentence after a list of paths.** Every `why` is written about one file ("differs
  from this one only in case"); a group of three read as a fact about the third. The group is
  prefixed `of each:` when it names more than one.

Considered and deliberately NOT changed: the `omitted` count stays out of `wholeIndexNote` (it is
a property of the question asked, not of the index), while `collisionsNotExamined` goes in (it is
a property of the repository).

### Round 25 — the disclosure half

- **The collision count reached no sentence when a name WAS asked.** The clause was wired only
  into the no-name path, so the one artifact shape the collision cap produces answered a real
  symbol with nothing at all — the silence the reader's own guard had just been fixed to prevent.
- **The mirror image: the walk's own dropped records were said only when a name was asked.** They
  are a property of the index, not of the question, so one artifact answered the same question
  about the index two different ways. They now have a shared clause both paths call.
- **Those records carried the lookup's words.** "The lookup is bounded" and
  `openlore analyze --include <path>` were said of records no lookup ever held and no path is
  known for. Their own sentence says the walk's record is bounded and advises nothing.
- **`git show HEAD:<path>` fails for the path this feature exists for.** The collision is read
  from the INDEX, so a force-added, not-yet-committed path is in it and not in `HEAD`, where the
  command exits 128. Now `git show :<path>`, and the `why` says "what git tracks" rather than
  "what is committed".
- **The whole-identifier boundary test was ASCII-only** (`/[\w$]/`) while the lookup admits
  Unicode names, so a name whose neighbour is outside ASCII was reported as a whole-identifier
  hit and the agent was sent to a line where the name is not.
- A singular count said "nothing about them".

### Round 25 — the collision lane

- **A pair whose one work-tree file was itself skipped put the other spelling in neither lane.**
  With nothing indexed for the fold key the loop read "no pair at all" and moved on; the tracked
  spelling's content is in no file the walk opened, and the only sentence the agent got named the
  other path, with a remedy that applied still never surfaces this one. Those pairs are now
  recorded with no byte comparison: there are no indexed bytes to compare against.
- **`git diff-files --name-only` prints repository-root-relative paths while `ls-files` prints
  cwd-relative ones.** One directory down, every dirtiness check missed, so a modified file stayed
  "settled" and its index entry was read as the bytes on disk — the substitution the previous round
  removed, back again through `analyze --directory`. Fixed with `--relative`. A dirty file is
  still `H` in `ls-files -v`, so `diff-files` is the only signal.
- **A case-only rename formed a pair against the file's own indexed self.** Git holds one entry,
  the dirent is spelled differently, and the pair test asked only whether the two spellings differ.
  Once the file was edited, every answer said "git tracks another path that differs from this one
  only in case" of a repository holding no such path, and advised renaming two files that are one.
  The disk spelling must now be tracked too.

Checked and NOT defects: glob metacharacters in a committed filename (git pathspec falls back to a
literal compare), the `hash-object` filter claim (a CRLF work tree hashes to the LF index blob),
intent-to-add (`diff-files` reports it), paths with newlines (every parse is `-z`), and an empty
`paths` list (no pathspec-less `ls-files` is reachable). A tracked file deleted from the work tree
is in neither lane by design: the reader drops `ENOENT` records as stale rather than standing.

### Round 26 — the product, and the rest of the diff

- **The analyze cache key ignored git's tracked list.** Which tracked source paths the index does
  not hold is computed from that list, and the key was source content plus config, so
  `git add -f dist/helper.ts` or `git rm --cached` changed the answer while every file's bytes
  stayed the same. `analyze` replied "up to date — source unchanged" over it: either a record
  naming a path git no longer tracks (advising the operator to index a build artifact), or no
  record at all where a tracked source file holds the only declaration of a symbol — the very
  silence this change exists to remove, surviving every later `analyze`. The fingerprint now hashes
  the tracked list. Hashed, not stat'd: `.git/index` is rewritten by an ordinary `git status`.
- **`search_code` was the one absent-answer surface the record was never wired into** — the
  highest-traffic one. A bare identifier query returned "Nothing in the index matched this query"
  with `moreMayExist: false` while the artifact named a tracked file whose text holds that name.
  The note now rides on that answer and the CLI prints it. `orient` stays as the earlier round
  decided (a task is a phrase, and name-mining prose produced false leads).
- **Tracked source under a committed dependency tree was dropped, not counted.** A repository
  tracking `vendor/`, `node_modules/`, `coverage/` or a virtualenv wrote no artifact at all, so
  every not-found answer in it read as a whole index. Counted now, and still never named: the path
  is another project's code and "index it" is the wrong remedy for a dependency tree. The other
  never-source groups stay out of the count — `.git` is not walked, OpenLore's own folder is its
  output, and a spec corpus is prose about the code.
- **The `maxFiles` cap was a finding with no action.** `--max-files <n>` is the remedy and was
  never offered, because the bounded-lookup action is appended only when the lookup ran short.
- **The watcher's git vouch was undone one clause later.** It was applied around
  `isGitignoredPath`, and then `ConfigurationWatchPolicy.admitted` re-read the same `.gitignore`
  for the root and every ancestor and refused — so in the one case the vouch exists for, a
  committed build folder the repository gitignores, `analyze` indexed the file and every later
  edit to it was dropped by the live lane. The vouch now reaches the policy, and skips only the
  ignore-file loop: the operator's `excludePatterns` and the file policies still decide.
- Smaller: a dead `INCLUDE_SETTING` export removed; `RepositoryMapSummary` now derives the two
  forwarded walker shapes instead of restating them (it had already drifted from both);
  `skipDirectorySegmentPattern([])` matched an absolute path and any doubled slash; and the
  env-extractor's comment named two folders that are not in its skip set.

Considered and NOT changed, with the reason:
- **`includePatterns` does not reach the watcher.** The walk re-admits a skipped folder for it; the
  watcher reads the setting nowhere, so such a file is indexed by `analyze` and not live-updated.
  True of `build`, `target` and `obj` before this change, and closing the other four ambiguous
  names widened it to them. Teaching the watcher the walk's include matcher, lineage prefixes
  included, is its own change; the comment at the site now says so rather than claiming parity.
- **A non-git checkout gets no disclosure.** Nothing is tracked there, so the invariant is
  vacuous, and the honest sentence would need the tracked list it does not have to avoid standing
  in every flat directory.

### Round 27 — the paperwork, and the newest fixes

Paperwork, which a reviewer reads as the record of the change:
- **Three spec scenarios, one task criterion and three docstrings still demanded `includePatterns`**,
  which rounds 9–10 stopped offering anywhere — one of them contradicting a SHALL in the same
  delta. The delta is what gets archived into the corpus agents read.
- **This change's PR body quoted an answer the code cannot produce**, and claimed "a setting is
  offered only where that setting would work" after the key stopped being offered at all.
- **A type doc described a gating condition the code deliberately no longer has**, and named "no
  repository", which is a different code that stays silent.

The newest fixes, attacked in turn:
- **The watcher vouch still did not work end to end.** It reached the two watch-decision sites and
  not `watched()`, the gate every `change` and `add` event passes through — so chokidar delivered
  the event for a committed `build/*.ts` and it was discarded there. The structural guard now
  covers every `watchPolicy.admitted` call, not only the `isIgnoredRelPath` ones.
- **The vouch discarded `.openlore-ignore` with the `.gitignore` it meant to lift.** That file is
  the operator's boundary and outranks `git add -f` in the walk, so the watcher would have
  live-indexed a path the walk refuses with reason `openlore-ignore` — the divergence inverted.
  The vouch now loads that one file and nothing else.
- **A cache-hit `analyze` could lose the disclosure.** The record every not-found answer reads
  could be deleted by a partial cleanup or an upgrade, and `analyze` replied "source unchanged"
  and rewrote nothing. A run that wrote a record now requires it to still be there. (This closes
  the gap the PR body had disclosed as out of scope.)
- **`dependencyTreeNotNamed` was a standing sentence with no proof and no action** — the whole
  note, identical for every name, forever, in any repository that commits a dependency tree: the
  defect the cap's clause was fixed for one round earlier. It now rides an answer only beside
  another disclosure, and the count stays in the record either way. Its wording also said "not
  indexed" where a committed symlink into the tree can put the same bytes in the index under
  another name; it now says "not indexed under those paths".
- **`search_code` claimed `moreMayExist: false` beside the new note.** That field is about the
  served limit, and read beside a note saying a tracked file the index does not hold contains the
  name it said the opposite in the same payload. The claim is now omitted when the note fires.

Considered and NOT changed, with the evidence:
- **Narrowing the tracked-list digest to "what the disclosure could name".** A review measured
  `git add NOTES.md` turning a 1.2 s cache hit into a 12.9 s re-analysis and proposed hashing only
  the subset the analysis reads. The subset is the listing again — a README, a fixture and a JSON
  file all pass `isNameableTrackedSource` — and most of that 12.9 s is the new file's own content,
  which re-analyzes with or without the digest. The `git ls-files` itself measured 10–14 ms for
  2,991 tracked files. Keeping the whole listing is both correct and the cheaper of the two.
