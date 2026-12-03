# Tasks — never turn "no caller found" into "no caller exists"

## 1. Reproduce first

- [ ] 1.1 Add one test per scenario in this delta, each through the tool an agent calls (`verify_claim`, `analyze_impact`, `find_dead_code`, the contract finding). Tests: `claim-verification.test.ts`, `graph.test.ts`, `reachability.test.ts`, `service-contract.test.ts`. Done when every scenario that describes a wrong answer today fails on 3.9.0, and the dead-chain and truly-unused scenarios pass on 3.9.0 and after.

## 2. The occurrence index

- [ ] 2.1 Build one occurrence index per index generation: each identifier, object key, member declaration and identifier-shaped string, with file and line, read as bytes. Store it beside the call graph. At query time, read again every file whose content hash differs from the generation, and every untracked or skipped file. Done when a caller added after the build, in a tracked, untracked or skipped file, makes the answer `unverifiable`, and an unchanged tracked file is not read again.
- [ ] 2.2 Classify each occurrence as declaration, own body, comment, plain import, resolved call or unexplained use, as in `design.md`. Done when a test covers each row of the design table, including a file with a NUL byte and a tracked file the index skipped.
- [ ] 2.3 Set limits: at most 200,000 files and 2 seconds per query. An answer that reaches a limit is `unverifiable` and names the limit. Done when `find_dead_code` on OpenLore takes at most 2 seconds longer than 3.9.0 (median of 5 runs, recorded in the PR).

## 3. Use it everywhere

- [ ] 3.1 Apply the rule to each answer listed in `design.md`. Done when each has a test from 1.1 that passes.
- [ ] 3.2 Register the new disclosure in `DISCLOSURE_CHANNELS` (`confidence-boundary.ts`). Done when `completeness-invariant.test.ts` passes, and `complete` is `false` whenever unexplained uses exist.

## 4. Prove it

- [ ] 4.1 Commit the comparison script (the same one `gate-releases-on-agent-outcomes` task 1.2 runs in CI), which uses the TypeScript compiler on OpenLore's own source at a pinned commit, and on fixtures that copy the private shapes. Done when it reports, for each function and method, the compiler result and OpenLore's verdict.
- [ ] 4.2 Done when 0 functions or methods with a real use get `confirmed` `dead` or `safe-to-change`. A person reads each mismatch and records why it is or is not a use.
- [ ] 4.3 Report how many unused exported functions are still `confirmed`. The target is at least 30 of 50 in the measured set. If it is missed, keep the safe rule and report the number to the owner.
