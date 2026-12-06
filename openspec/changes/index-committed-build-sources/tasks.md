# Tasks — index source that git tracks in a folder the walker skips by name

## 1. Walker

- [x] 1.1 List tracked paths once per walk with `git ls-files -z` through `gitPathArgs`, compare them with `toRepositoryPath` paths, and admit tracked source under the names above. Test: `file-walker.test.ts`. Done when a tracked `pkg/build/a.ts` is indexed, an untracked `pkg/build/b.js` is not, and a force-added file that `.gitignore` matches is indexed, on macOS, Linux and Windows.
- [x] 1.2 Move every copy of the skip list to the shared function: `file-walker.ts` (`SKIP_DIRECTORIES` and `loadIgnorePatterns`), `mcp-watcher.ts` (`IGNORED_DIR_NAMES`), `service-contract.ts` (`SKIP_DIR`), `env-declaration-scan.ts`, `constants.ts` (`CONFIGURATION_PRUNED`), `project-detector.ts`, `coverage-analyzer.ts`, `test-suggester.ts`, `cold-start-bootstrap.ts` and `preflight/diff.ts`. Done when a test fails if a list decides on its own.

## 2. Answers

- [x] 2.1 Persist the skipped tracked source files (path and reason, at most 10,000, with the omitted count) in the analysis output. Done when the list survives a restart.
- [x] 2.2 Use it in every not-found answer: `analyze_impact`, `get_subgraph`, `trace_execution_path`, `find_path` and `verify_claim`. Done when a symbol in an excluded tracked folder names the folder and `includePatterns`, and a symbol in a file with a NUL byte names the file and "binary".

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
