# Tasks — check accuracy in CI, and agent results before a release claims value

## 1. Group 1: accuracy in CI

- [ ] 1.1 Record a decision that refines ADR-0038 item 6 to allow this CI check, and mark the "Not doing" row as partly restored. Done when the owner approves it.
- [ ] 1.2 Port the compiler comparison with a pinned snapshot and fixed seed. Done when it reports recall, precision and false absence verdicts, fails on 3.9.0, and runs in at most 10 minutes in CI.
- [ ] 1.3 Port the 24 edits as a committed fixture. Done when CI checks each expected code and each harmless edit. Accept `export-visibility-reduced` and `param-became-required` for the two cases the first answer key missed, and record that correction.
- [ ] 1.4 Add the Python fixture with Python's `ast` module as the independent check. Done when it fails on 3.9.0.
- [ ] 1.5 Commit the recall baseline file. Done when a pull request that lowers it fails unless it carries the owner's approval.

## 2. Group 2: agent runs

- [ ] 2.1 Extend `bench-agent.ts` with edit tasks, the isolation rules above and no extra prompt in the WITH arm. Done when a planted project hook, user hook, plugin, skill, `CLAUDE.md` line and `openlore` on `PATH` each stop the run.
- [ ] 2.2 Score the four results from the final files, the held-out tests and the answer text. Done when the saved contract runs give 0 fixes in both groups and 4 false statements with OpenLore, and the two false uses and four false misses are scorer tests.
- [ ] 2.3 Write tasks where OpenLore should say nothing, and tasks whose break the compiler, the tests and plain Claude may miss. Done when the rule and run counts are committed before the first run.
- [ ] 2.4 Refuse to write results for a non-fixture repository to `bench/results`. Done when a test shows the refusal.

## 3. Group 3: release rule

- [ ] 3.1 Write the release rule in `docs/publishing.md`, applying to each place a claim can appear. Done when the owner approves it.
- [ ] 3.2 Run Claude Code and Codex, each with its own settings, version and result. Ask the owner before paid Codex runs. Done when each is listed as passed, failed or not tested, and every other client as not tested.
