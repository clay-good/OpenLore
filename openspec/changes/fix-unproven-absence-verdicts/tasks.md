# Tasks — never turn "no caller found" into "no caller exists"

## 0. Slice 1 (built): `verify_claim` and `analyze_impact`

- [x] 0.1 Search the working tree at query time for each name (`src/core/services/unexplained-uses.ts`), with the rules in `design.md`: tracked (with submodules) and untracked files, decoded as UTF-8 so the index's string offsets line up, a NUL byte searched like any byte, reads confined to the repository. Limits: 2 seconds (including the file list), 200,000 files, 1 GiB; past one, the search is incomplete. A stored index (2.1) is not needed yet: on three repositories of 1,600 to 3,000 files, one name took 45 to 85 ms and 50 names 0.6 to 1.3 s.
- [x] 0.2 `verify_claim` `dead` and `safe-to-change`: a `confirmed` verdict becomes `unverifiable` when the name, or for `dead` the name of any symbol that reaches it, has a use the graph does not explain, or the search is incomplete. Python dunder methods (`implicit-call`) and liveness roots for `safe-to-change` (`entry-point`, the same roots `deadCodeIds` uses) are never confirmed.
- [x] 0.3 `analyze_impact`: a seed with no caller of its own gets the same search; with uses or an incomplete search, `complete` is `false`, `riskLevel` is `unassessed` (ranked with `high` in `blast_radius`), and the strategy names the uses instead of "refactor freely". The crossing carries the disclosure, so `DISCLOSURE_CHANNELS` needs no new entry (3.2).
- [x] 0.4 Re-ran the 300 sampled functions with real callers: 0 are now `confirmed` `safe-to-change` (was 33) or `dead` with a real use, and 0 `analyze_impact` answers say complete or low risk for them (was 30 and 27).

## 0b. Slice 2 (built): `find_dead_code` and the leaf and low-risk lists

- [x] 0.5 `find_dead_code`: a `high` candidate whose name, or the name of a symbol that reaches it, has a use the graph does not explain is `low` and names the use. When the search is incomplete, no candidate is `high` (it is `medium`, with the reason). Either case adds an `unexplained-uses` crossing, so `complete` is `false`. One search covers every candidate.
- [x] 0.6 The leaf list no longer calls such a callerless leaf "unreachable" or "safe to delete", and the low-risk list no longer calls such a symbol "safe to rename"; each names the use, or says the search could not run.
- [x] 0.7 `verify_claim` uses the same helper (`unexplainedChainUses`), so the two answers cannot disagree.
- [x] 0.8 The search now looks for the target names with one pattern and checks identifier boundaries, instead of splitting every file into identifiers: same matches, about 10 times faster (one name on OpenLore: 1.7 s → 0.2 s). Another symbol's declaration of the same name is not a use. On OpenLore, `find_dead_code` takes 349 ms (median of 5; was 224 ms) and rates 6 candidates high (was 9): the 3 removed are `resolve`, `build` and a `constructor`, names used hundreds of times.

## 0c. Slice 3 (built): the remaining answers

- [x] 0.9 `tested`: a test file that names the symbol where the graph has no edge makes `refuted` `unverifiable`, naming the line.
- [x] 0.10 `endpoint-consumed`, `certify_service_contract` and the contract briefing: a line that mentions the operation's path, matched segment by segment (a parameter matches a substitution, a placeholder, one segment, or a string that code concatenates onto), with no matched call site, makes "no caller" "no matched caller found" with the lines named, and `endpoint-consumed` `unverifiable`. Specifications, the server's own route file, and a call the extractor read with another method are not mentions.
- [x] 0.11 A method of a class that extends or implements a type outside the index, a method of an object literal, a function assigned to a property, a Rust method in an `impl Trait for Type` block, and an exported Go method (Go interfaces are satisfied implicitly) are never confirmed `dead` or `safe-to-change`, and are `low` in `find_dead_code`. Bases are read from every class header at nesting depth 0 (TypeScript, JavaScript, Java, C#, Kotlin, Swift, Scala, Dart, PHP, C++, Ruby, Python), and a base the file imports from a package is outside the index even when a local class has its name.
- [x] 0.12 Design rule 2: a top-level TypeScript or JavaScript function that a module does not export is searched in its own file only.

## 1. Reproduce first

- [x] 1.1 Add one test per scenario in this delta, each through the tool an agent calls (`verify_claim`, `analyze_impact`, `find_dead_code`, the contract finding). Tests: `claim-verification.test.ts`, `graph.test.ts`, `reachability.test.ts`, `service-contract.test.ts`. Done when every scenario that describes a wrong answer today fails on 3.9.0, and the dead-chain and truly-unused scenarios pass on 3.9.0 and after.

## 2. The occurrence index

Superseded by the query-time search (decision a3b449fd): it reads the working tree as it is, so no
answer can rest on a stale file, and it stays within the 2.3 bar. The classification of 2.2 is the
rule table in `design.md`, built into the search (`unexplained-uses.ts`) and tested there.

- [x] 2.1 (superseded) Build one occurrence index per index generation: each identifier, object key, member declaration and identifier-shaped string, with file and line, read as bytes. Store it beside the call graph. At query time, read again every file whose content hash differs from the generation, and every untracked or skipped file. Done when a caller added after the build, in a tracked, untracked or skipped file, makes the answer `unverifiable`, and an unchanged tracked file is not read again.
- [x] 2.2 (done in the search) Classify each occurrence as declaration, own body, comment, plain import, resolved call or unexplained use, as in `design.md`. Done when a test covers each row of the design table, including a file with a NUL byte and a tracked file the index skipped.
- [x] 2.3 Set limits: at most 200,000 files and 2 seconds per query. An answer that reaches a limit is `unverifiable` and names the limit. Done when `find_dead_code` on OpenLore takes at most 2 seconds longer than 3.9.0 (median of 5 runs, recorded in the PR).

## 3. Use it everywhere

- [x] 3.1 Apply the rule to each answer listed in `design.md`. Done when each has a test from 1.1 that passes.
- [x] 3.2 Register the new disclosure in `DISCLOSURE_CHANNELS` (`confidence-boundary.ts`). Done when `completeness-invariant.test.ts` passes, and `complete` is `false` whenever unexplained uses exist.

## 4. Prove it

- [x] 4.1 Commit the comparison script (the same one `gate-releases-on-agent-outcomes` task 1.2 runs in CI), which uses the TypeScript compiler on OpenLore's own source at a pinned commit, and on fixtures that copy the private shapes. Done when it reports, for each function and method, the compiler result and OpenLore's verdict.
- [x] 4.2 Done when 0 functions or methods with a real use get `confirmed` `dead` or `safe-to-change`. A person reads each mismatch and records why it is or is not a use.
- [x] 4.3 Report how many unused exported functions are still `confirmed`. The target is at least 30 of 50 in the measured set. If it is missed, keep the safe rule and report the number to the owner.

Results on OpenLore's own source (2026-12-04, `npx tsx scripts/check-absence-verdicts.ts`): 7,019
functions and methods, 65 with no compiler reference outside comments.

- 4.1: the script is `scripts/check-absence-verdicts.ts`. The fixtures that copy the private shapes are the
  scenario tests in `claim-verification.test.ts`, `claim-kinds-graph.test.ts`,
  `service-contract.test.ts` and `reachability.test.ts`.
- 4.2: 0 functions with a real use are `confirmed`. The first run found 2 that were wrong:
  `renderCall` and `renderResult` in `src/pi/extension.ts`, methods of an object literal that the Pi
  host calls through its own interface. Object members are now never confirmed (0.11). Read by hand:
  20 are `dead` with every use inside another dead function (a dead chain, which `dead` may confirm),
  and 2 (`EdgeStore.getFileHashes`, `buildImportMap`) have only a `{@link}` in a comment, which is not
  a use.
- 4.3: 27 of 36 unused exported functions are still `confirmed` (75%; the target was 30 of 50, 60%).
  9 of 15 unused methods are. The rest share a name with something used elsewhere (`load`, `matches`,
  `report`, `warn`). `find_dead_code` takes 371 ms (median of 5; 224 ms on 3.9.0) and rates 6
  candidates high.
