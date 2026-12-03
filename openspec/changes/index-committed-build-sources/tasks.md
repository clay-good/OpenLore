# Tasks — index source that git tracks in a folder the walker skips by name

## 1. Walker

- [ ] 1.1 List tracked paths once per walk with `git ls-files -z` through `gitPathArgs`, compare them with `toRepositoryPath` paths, and admit tracked source under the names above. Test: `file-walker.test.ts`. Done when a tracked `pkg/build/a.ts` is indexed, an untracked `pkg/build/b.js` is not, and a force-added file that `.gitignore` matches is indexed, on macOS, Linux and Windows.
- [ ] 1.2 Move every copy of the skip list to the shared function: `file-walker.ts` (`SKIP_DIRECTORIES` and `loadIgnorePatterns`), `mcp-watcher.ts` (`IGNORED_DIR_NAMES`), `service-contract.ts` (`SKIP_DIR`), `env-declaration-scan.ts`, `constants.ts` (`CONFIGURATION_PRUNED`), `project-detector.ts`, `coverage-analyzer.ts`, `test-suggester.ts`, `cold-start-bootstrap.ts` and `preflight/diff.ts`. Done when a test fails if a list decides on its own.

## 2. Answers

- [ ] 2.1 Persist the skipped tracked source files (path and reason, at most 10,000, with the omitted count) in the analysis output. Done when the list survives a restart.
- [ ] 2.2 Use it in every not-found answer: `analyze_impact`, `get_subgraph`, `trace_execution_path`, `find_path` and `verify_claim`. Done when a symbol in an excluded tracked folder names the folder and `includePatterns`, and a symbol in a file with a NUL byte names the file and "binary".

## 3. Prove it

- [ ] 3.1 Index a fixture that copies repository B's layout. Done when all tracked source files under the build folder are indexed, the missing functions are found, and no untracked output is added.
