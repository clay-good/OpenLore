# Record calls made outside named functions, and Python private functions

> Priority: P0 · Not built
> Reaches the agent through: every answer built on callers: `analyze_impact`, `verify_claim`, `blast_radius`, test selection, hook briefings
> Why it helps the agent: it sees the callers that grep sees, and keeps the precision that grep does not have.
> Evidence (2026-11-30, OpenLore 3.9.0): OpenLore's own source; repository B, a private TypeScript application of about 1,300 source files; repository C, a private Python project of about 1,150 source files. Private code is never committed: tests reproduce its shapes in fixtures.

## Problem

Call sites outside test files, for 150 sampled functions per repository:

| Repository | OpenLore recall | OpenLore precision | grep recall | grep precision |
|---|---|---|---|---|
| OpenLore | 84.2% | 95.5% | 99.2% | 60.0% |
| repository B | 61.9% | 99.4% | 99.2% | 21.3% |

Precision is a lower bound: the compiler check misses some dynamic imports. Two rules cause most misses:

- A call with no enclosing named function is dropped (`if (!caller) continue`, for example
  `call-graph.ts:1446` and `:1654`; about 25 sites). In OpenLore, 45 of 59 misses were module-level
  calls (26) or calls in module-level anonymous callbacks (19). In repository B, 157 of 200 were
  module-level calls, and 39 were in files the index skipped (`index-committed-build-sources`).
- Python functions whose names start with an underscore get no node (`call-graph.ts:1604`,
  `signature-extractor.ts:110`). This includes dunder methods other than `__init__`. In repository
  C, 2,161 of 2,161 such module-level functions were absent and 0 of 3,588 others were. Calls made
  inside them are lost too.

## What changes

- **A module caller.** A resolved call with no enclosing named function gets one module caller per file, shown as module code in that file, with the real call line.
- It has no span. `findEnclosingFunction`, `computeEnclosing`, `ensureUniqueNodeIds` and dynamic-boundary attribution never see it. It is used only after the enclosing lookup misses, so existing node ids do not change.
- In a test file it is a test node, so test selection and `tested` read it as a test.
- **Liveness.** Module code runs when its file loads. The module caller is live when its file is a liveness root, is imported by a live file, or is a test file. A function called only from module code is then live.
- **Python private and dunder functions are nodes**, and their calls are edges, in the call graph and the signature extractor.
- Each language states in the language-support registry whether it records module callers. A language without it discloses the gap.

## What does not change

- Existing node ids do not change. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- Message sends and dynamic-dispatch sites keep the `unattributed-caller` reason of the live requirements (`UnpairedMessageSendsAreDisclosedAsTransportBoundaries`, `DynamicBoundaryVocabularyIsClosedAndGroundedInSyntax`). This change covers call edges only.

## Limits we disclose

- TypeScript, JavaScript and Python come first. Other languages follow with their own fixtures.
- Calls through unresolved method receivers stay a disclosed gap (14 of OpenLore's 59 misses were inside a named function).
- The graph grows. The cost is measured before merge.

## Depends on

`fix-unproven-absence-verdicts` first, so a gap this change leaves gives `unverifiable`, not a false answer. The comparison script from that change is reused here.
