# Tasks — check accuracy in CI, and agent results before a release claims value

## 1. Group 1: accuracy in CI

- [x] 1.1 Record a decision that refines ADR-0038 item 6 to allow this CI check, and mark the "Not doing" row as partly restored. Done when the owner approves it. **Done:** approved 2026-12-13, decision 58a4ee33, ADR-0043; the `ROADMAP.md` row says "partly restored".
- [x] 1.2 Port the compiler comparison with a pinned snapshot and fixed seed. Done when it reports recall, precision and false absence verdicts, fails on 3.9.0, and runs in at most 10 minutes in CI. **Done:** `scripts/check-accuracy.ts` (CI job `accuracy`) runs `check-call-site-recall.ts` and `check-absence-verdicts.ts` on OpenLore's source at 4a395afbb (seed 1; recall on 300 functions, absence answers on a sample of 200 of the 587 functions a claim can be confirmed for, of which the compiler locates 199) and on a TypeScript fixture of every call shape. On 3.9.0's source it fails: 138 false answers on the snapshot and 7 on the fixture; recall 742/800 and 8/15 against 776/800 and 14/15 (the fixture as it was then; it now has 16 call sites, 15 recorded). Locally the whole job takes about 3.5 minutes.
- [x] 1.3 Port the 24 edits as a committed fixture. Done when CI checks each expected code and each harmless edit. Accept `export-visibility-reduced` and `param-became-required` for the two cases the first answer key missed, and record that correction. **Done:** `src/bench/accuracy/edit-cases.ts` (correction recorded in its header), run through the real `verify_change` and before-stop hook. A break needs an expected code and a hand-back (except `expected-value-changed`, which is advisory by design); a harmless edit must not be handed back. Four breaks were added after a mutation review (17 breaking, 11 harmless). No known failure remains: `renamed-with-every-caller` is no longer handed back, because a complete text search of the working tree for the old name now clears a private export's rename (decision 5d432447).
- [x] 1.4 Add the Python fixture with Python's `ast` module as the independent check. Done when it fails on 3.9.0. **Done:** `scripts/check-python-call-sites.ts` on the `py-call-shapes` fixture. On 3.9.0: 3 false answers (`public_target` and `compute_default` confirmed dead and safe) and recall 3/9 against 8/9.
- [x] 1.5 Commit the recall baseline file. Done when a pull request that lowers it fails unless it carries the owner's approval. **Done:** `bench/accuracy/baseline.json`. With `--base-ref`, a lower recall, precision or true-absence count, a new or changed known failure, a changed fixture, checker or population, or a moved snapshot fails unless the pull request has the `accuracy-baseline-lowered` label, and a higher measure fails until it is written into the baseline (`loweredBy` and `ciVerdict` in `baseline.test.ts`).

## 2. Group 2: agent runs

- [ ] 2.1 Extend `bench-agent.ts` with edit tasks, the isolation rules above and no extra prompt in the WITH arm. Done when a planted project hook, user hook, plugin, skill, `CLAUDE.md` line and `openlore` on `PATH` each stop the run.
- [ ] 2.2 Score the four results from the final files, the held-out tests and the answer text. Done when the saved contract runs give 0 fixes in both groups and 4 false statements with OpenLore, and the two false uses and four false misses are scorer tests.
- [ ] 2.3 Write tasks where OpenLore should say nothing, and tasks whose break the compiler, the tests and plain Claude may miss. Done when the rule and run counts are committed before the first run.
- [ ] 2.4 Refuse to write results for a non-fixture repository to `bench/results`. Done when a test shows the refusal.

## 3. Group 3: release rule

- [ ] 3.1 Write the release rule in `docs/publishing.md`, applying to each place a claim can appear. Done when the owner approves it.
- [ ] 3.2 Run Claude Code and Codex, each with its own settings, version and result. Ask the owner before paid Codex runs. Done when each is listed as passed, failed or not tested, and every other client as not tested.
