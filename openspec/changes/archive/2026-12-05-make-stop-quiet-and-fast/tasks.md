# Tasks — make the stop check fast, and hand back only a break the agent can act on

## 1. Early exit and noise

- [x] 1.1 Record the dirty files' content hashes at the session's first hook, and compare them at stop. Test: `hook.test.ts`. Done when a file that was dirty before the session and unchanged is not reported, and a `sed -i` edit made through the shell is.
- [x] 1.2 Exit before loading the graph when nothing changed and nothing is open, and still record the run. Done when a read-only turn prints nothing, does not open the index, and `openlore status` counts the run.
- [x] 1.3 Return a "not applicable" state for checks with no input, and register it in `confidence-boundary.ts`. Done when a repository without specs never lists `check_spec_drift`, a spec read that fails still does, and `completeness-invariant.test.ts` passes.
- [x] 1.4 Define, for each check, which changed files it covers. Name an incomplete check only when the diff has such a file. Done when a test covers each check in `verify-change.ts`.
- [x] 1.5 Move notices with no action from the stop line to `openlore status`. Done when the harmless edits of the replay print no such notice, and status shows it.

## 2. Hand-back rule

- [x] 2.1 Check each known use against the new declaration. Done when an updated caller closes the finding, an old caller keeps it open with `fix`, and a spread call keeps it open with `decide`.
- [x] 2.2 Apply the published-package table, with the nearest manifest deciding in a monorepo. Done when a private app, a published library, a monorepo package and an undecidable package each give the result in the scenarios.

## 3. Speed and proof

- [x] 3.1 Profile the stop check on OpenLore and the repository-B fixture. Done when each part over 0.5 s has a measured cause, including why `architecture` is incomplete on OpenLore.
- [x] 3.2 Meet the limits in `hook-latency.test.ts` (raw targets before its multiplier): p95 at most 1.5 s with no changes and at most 5 s for a one-file edit. Done when the test fails on 3.9.0 and passes after.
- [x] 3.3 Replay the edits through the real stop (`hook-stop-replay.test.ts`). **Disclosed:** the proposal's 24-edit fixture comes from `gate-releases-on-agent-outcomes` task 1.2, which is not built, so it does not exist to replay; the replay covers 6 breaks and 8 harmless edits instead of 13 and 11. Done: every break is handed back, no harmless edit is, and the all-callers-updated run gets no `fix`.
