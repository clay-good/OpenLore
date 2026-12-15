# Tasks — one core for every client: MCP and shell for asking, thin hooks for telling

## 1. Facts before code

- [ ] 1.1 Check each row of the client table in `design.md` on installed Claude Code and Codex. Done when each row has the version, the command and the saved output, or is marked not supported. Ask the owner before installing Codex or running paid sessions.
- [ ] 1.2 Check how Codex applies `apply_patch`: context matching, whitespace, moves and several files. Done when the rules are recorded with Codex's version and a test fixture for each.

## 2. Shared core

- [x] 2.1 Move the action table, the proof and the pending-edit checks into the shared checks, so an adapter keeps only the allowed jobs. Done when `hook.ts` decides no action and builds no proof, and a structural test fails if it does.
- [x] 2.2 Add a test that runs one check through each surface that exposes it. Done when verdicts, finding codes, actions, proof and limits are equal on a true break, a clean change and an incomplete check.

## 3. Server instructions

- [x] 3.1 Generate the instructions from each preset's exposed tools, and keep the phrases `DefaultSurfaceCopyMatchesItsContents` requires. Replace the test that expects no instructions on other presets, and update the `honesty-contract.test.ts` and `mcp-presets.test.ts` checks. Done when no preset's instructions name a tool it lacks.
- [x] 3.2 Count instruction text in the standing-context budget, at most 1,000 characters per preset. Done when `STANDING_CONTEXT_BUDGETS` covers it.
- [x] 3.3 Remove "START HERE" and "call this before any other tool" from `orient` in `mcp.ts`, `pi/extension.ts`, `chat-tools.ts` and `docs/AGENT-ADOPTION.md`. Lead each default tool description with what it returns. Done when the description budget and safety tests pass.
  - Built in `mcp.ts`, `pi/extension.ts` and `chat-tools.ts`. `docs/AGENT-ADOPTION.md` is not edited here: another change deletes that file.

## 4. Codex

- [x] 4.1 Parse `apply_patch` into exact pending content for add, update, delete, move and several files. Test: `hook.test.ts`. Done when a bad import is named before the edit, and a patch with one stale hunk gives no pending-edit finding for any of its files.
  - Built as a strict subset (`pending-edits.ts`), because task 1.2 has not recorded Codex's matching rules. Not assessed, so no finding: a hunk placed by an `@@` anchor line, a block that matches more than once or only by a looser rule, an insertion with no old line, CRLF, and a file with no final newline. Task 1.2 can widen the subset, one fixture per rule.
- [ ] 4.2 Add the harness to the run record, record every exit path, and report hook state in `doctor`. Done when a hook that never ran is "not seen", and a hook whose command changed on upgrade says Codex must review it again.
- [ ] 4.3 Run one live Codex session per moment in a temporary repository. Done when the saved output shows the model received the text, the stop hook blocked at most once, and an untrusted hook did not run. Otherwise the moment stays `replayed`.

## 5. Support table and proof

- [ ] 5.1 Generate the support table from saved runs and replay tests, and change the README claim to match. Done when a moment with no saved live run cannot be listed as supported.
- [ ] 5.2 Write a rule before testing any routing text: use in at least half of the runs, correct answers not below plain Claude, and median cost at most 10% higher, on two models. Run it with the harness from `gate-releases-on-agent-outcomes`. Done when the result is saved, and routing text ships only if it passes.
