# Index source that git tracks in a folder the walker skips by name

> Priority: P1 · Not built
> Reaches the agent through: every answer about a file in such a folder, and every "not found" answer
> Why it helps the agent: committed code is found, or the agent is told which file was skipped and why.
> Evidence (2026-11-30, OpenLore 3.9.0): OpenLore's own source; repository B, a private TypeScript application of about 1,300 source files; repository C, a private Python project of about 1,150 source files. Private code is never committed: tests reproduce its shapes in fixtures.

## Problem

The walker always skips folders by name: `build`, `out`, `target`, `bin`, `obj`, `android`, `ios`,
`vendor` and others (`SKIP_DIRECTORIES`, `file-walker.ts`). Some of these names often hold committed
source. In repository B, git tracks 60 source files under `pkg/build` (the name is changed here).
None is in the index: 9 of 150 sampled functions could not be found, and 37 call sites were missed.
OpenLore and repository C have no such files.

A tenth missing function has another cause: its file contains a NUL byte, so the walker skips it as
binary. Five tracked source files in repository B contain one, and the walk skipped 2 as binary.

The walk counts skips by reason but keeps no paths, so a not-found answer can only say "No function
matching". The same skip names are repeated in at least eight other lists (task 1.2).

## What changes

- For the names `build`, `out`, `target`, `bin`, `obj`, `android` and `ios`, the walker enters the folder when git tracks source files there, and indexes only those tracked files.
- Dependency and cache folders stay out: `node_modules`, `dist`, `vendor`, `coverage`, `__pycache__` and the rest.
- A file git tracks is included even when `.gitignore` matches it, because someone added it on purpose. `excludePatterns`, generated-file rules and the file cap still apply.
- One shared function decides, and every skip list uses it. The watcher watches only the tracked paths in those folders.
- The walker keeps a bounded list of skipped tracked source files with their reason. Every not-found answer names the matching file and reason, and the setting that includes it when there is one.

## What does not change

- The `--include` flag still overrides every exclusion. A repository-authored `analysis.includePatterns` is gated on the repository's own ignore files, and the walk says so and names the flag. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- Without git, the skip list works as it does today, and not-found answers say so.

## Limits we disclose

- A committed build output can enter the index. The generated-file rules still mark it, and `excludePatterns` removes it.
- Untracked files in these folders stay out until they are added to git.
- A source file skipped as binary stays out. It is named, not parsed.

## Depends on

Nothing. The second source in `fix-unproven-absence-verdicts` already searches skipped tracked files.
