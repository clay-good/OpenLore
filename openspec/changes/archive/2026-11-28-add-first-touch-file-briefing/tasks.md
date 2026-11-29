# Tasks

## 1. The briefing

- [x] 1.1 Add `renderFileBriefing(root, file, moment)` in a new `src/core/services/file-briefing.ts`.
      It returns the closed list of lines from the proposal, each with its proof, or nothing. Test:
      `src/core/services/file-briefing.test.ts` on a fixture repository. Done when each line kind
      appears for a file that has it, and a file with none returns nothing.
      Built: lines 1 to 4 on a real analyzed fixture (`file-briefing-fixture.ts`). Callers count only
      resolved edges (import, re-export, inferred receivers) and say that calls outside named
      functions are not counted. Line 3's export half is "used from other packages" (the nearest
      `package.json`). Accepted decisions are `approved`, `auto-approved` or `synced`, not
      superseded. A long line drops whole names to fit. Not built: line 5 (commits since the
      previous session), which needs `add-session-catch-up-briefing`; listed in ROADMAP "Not doing".
- [x] 1.2 Leave out facts that the session ledger's served set already holds. Test:
      `src/core/services/file-briefing.test.ts`. Done when a symbol `orient` served is not listed again.
      Built: the served set is the worktree's lease tokens since the session's record started (its
      first prompt), matched by span; `hook.test.ts` issues a token and reads through the hook.
- [x] 1.3 When the file's hash differs from the index, say so in line 1 and keep only lines 2 and 3.
      Test: same file. Done when an edited fixture file gets the stale line and no caller line.
      Built: keeps only line 2. Line 3 is left out too: a route registered in the file and the
      symbols other packages use are read from its indexed text, so they are not exact once it
      changed (ADR-0038 trust bar). Line 2's anchors are checked against the current text. A file
      in the index's stale region, or one that cannot be read, gets its own first line. A file
      written after the last full build (the watcher keeps callers current, but not the route
      inventory or the call graph that test evidence reads) gets "not assessed" for routes and
      tests.

## 2. Hook moments

- [x] 2.1 Add `after-read` to `HOOK_MOMENTS` (`src/core/services/hook-session.ts`) and a fast-exit
      entry that checks the session record before importing the CLI. Test:
      `src/cli/commands/hook.test.ts`. Done when a repeat touch prints nothing and the latency test
      shows p95 ≤ 150 ms on the fixture.
      Built: `src/cli/hook-read.ts` (`dist/cli/hook-read.js`); a module-load probe in
      `src/cli/hook-read.test.ts` shows a repeat read never loads `cli/index`; the budget is in
      `hook-latency.test.ts` (about 120 ms measured on macOS), with a probe there that fails if
      the built entry loads the CLI. The record write is serialized per session (parallel reads).
- [x] 2.2 Call `renderFileBriefing` from `after-read` and from `before-edit` for a file not yet
      briefed, inside each moment's budget (`BUDGET_CHARS`, `TIMEOUT_MS`). Test:
      `src/cli/commands/hook.test.ts`. Done when the first read prints the briefing as
      `additionalContext`, the second read prints nothing, and a timeout prints nothing.
      Built: Claude Code makes the agent read an existing file before it edits it, so the edit of a
      file already briefed at its read gets the edit moment's own line (asserting tests) once.
- [x] 2.3 Wire `PostToolUse` with matcher `Read` in `MANAGED_HOOKS`
      (`src/cli/install/adapters/claude-code.ts`), per repository only. Test:
      `src/cli/install/install.test.ts`. Done when install adds the group, uninstall removes it,
      and a user-scope install does not add it.
      Built: wired only from a built install, to the fast entry; an install with no built entry
      (an `npx` run) wires no read hook and removes one an earlier install wrote.
- [x] 2.4 `hooks.after-read: false` turns the moment off; `openlore status` lists it in
      `hookMoments`. Test: `src/cli/commands/status.test.ts`.
- [x] 2.5 In `after-read`, call `markUsed(session, { kind: 'read', files })`
      (`src/core/services/hook-session.ts`) before the moment prints its own lines, and add "a read of
      a file it names" to `USED_MEANS` (`src/cli/commands/status.ts`) and the evidence-yield docs
      (moved from `add-pushed-evidence-yield` task 2.1). Test: `src/cli/commands/hook.test.ts`. Done
      when a read of a file a pushed line names marks it used, and a read of another file does not.

## 3. Proof from use

- [x] 3.1 Run the built CLI in this repository: read 10 files from a real task and record which
      briefings were printed and whether each line was correct by hand. Done when the PR body
      holds the table and no line was wrong.
      Built: 10 reads and 2 edits through the built hooks (`dist/cli/hook-read.js`,
      `dist/cli/index.js hook before-edit`) in this repository; every printed line checked against
      the source by grep; the table is in the PR body (#827). No line was wrong.
- [ ] 3.2 After one week of daily use in this repository, paste the `openlore status` evidence
      yield lines into this change's PR, and cut or fix each kind it names as a candidate (moved
      from `add-pushed-evidence-yield` task 4.1).
      Not built: it needs a week of daily use after this ships; listed in ROADMAP "Not doing".
