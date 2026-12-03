# Tasks — make the stop check fast, and hand back only a break the agent can act on

## 1. Early exit and noise

- [ ] 1.1 Record the dirty files' content hashes at the session's first hook, and compare them at stop. Test: `hook.test.ts`. Done when a file that was dirty before the session and unchanged is not reported, and a `sed -i` edit made through the shell is.
- [ ] 1.2 Exit before loading the graph when nothing changed and nothing is open, and still record the run. Done when a read-only turn prints nothing, does not open the index, and `openlore status` counts the run.
- [ ] 1.3 Return a "not applicable" state for checks with no input, and register it in `confidence-boundary.ts`. Done when a repository without specs never lists `check_spec_drift`, a spec read that fails still does, and `completeness-invariant.test.ts` passes.
- [ ] 1.4 Define, for each check, which changed files it covers. Name an incomplete check only when the diff has such a file. Done when a test covers each check in `verify-change.ts`.
- [ ] 1.5 Move notices with no action from the stop line to `openlore status`. Done when the 11 harmless edits print no such notice, and status shows it.

## 2. Hand-back rule

- [ ] 2.1 Check each known use against the new declaration. Done when an updated caller closes the finding, an old caller keeps it open with `fix`, and a spread call keeps it open with `decide`.
- [ ] 2.2 Apply the published-package table, with the nearest manifest deciding in a monorepo. Done when a private app, a published library, a monorepo package and an undecidable package each give the result in the scenarios.

## 3. Speed and proof

- [ ] 3.1 Profile the stop check on OpenLore and the repository-B fixture. Done when each part over 0.5 s has a measured cause, including why `architecture` is incomplete on OpenLore.
- [ ] 3.2 Meet the limits in `hook-latency.test.ts` (raw targets before its multiplier): p95 at most 1.5 s with no changes and at most 5 s for a one-file edit. Done when the test fails on 3.9.0 and passes after.
- [ ] 3.3 Replay the 24-edit fixture and the 8 layering and required-parameter runs. Done when all 13 breaks are found, 0 of the 11 harmless edits are handed back, and 0 runs whose callers are all updated get a `fix`.
