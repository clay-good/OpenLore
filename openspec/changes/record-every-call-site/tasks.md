# Tasks — record calls made outside named functions, and Python private functions

## 1. Nodes and edges

- [x] 1.1 Add the module caller for TypeScript and JavaScript. Test: `call-graph.test.ts`. Done when a module array, a top-level call and an anonymous `.action()` callback give edges at the right lines, and the node id set of OpenLore's own graph is unchanged apart from the new module callers.
- [x] 1.2 Do the same for Python, and remove the underscore rule in `call-graph.ts` and `signature-extractor.ts`. Done when the 10-line Python fixture has three nodes and two edges, and `__call__` and `__eq__` methods are nodes.
- [x] 1.3 Review every `findEnclosingFunction` call site outside tests. Done when each one uses the module caller, or is a message or dispatch site that keeps `unattributed-caller`, or is listed as a disclosed gap for its language.
   Result: the TypeScript/JavaScript call and `new` loops and the Python direct and method call loops use the module caller. The Python `self.<field>` loop keeps the skip (`self` at module level names no instance). Go, Rust, Ruby, C++, Swift, Dart and the query-driven languages keep the skip and are disclosed by the `moduleCallers` registry capability. The cross-file passes (HTTP, message topology, dynamic boundary, routes) keep `unattributed-caller`. The module caller has an empty span, so no other lookup can match it.

## 2. Readers

- [x] 2.1 Exclude the module caller from hub, god-function, entry-point, dead-code, coverage-gap, clone, leaf and low-risk candidates, from search indexes and `orient` ranking, from symbol continuity and from the public surface. Done when a test for each fails without the exclusion.
- [x] 2.2 Name it as "module code in <file>" in briefings and caller lists. Done when the before-edit caller line counts it as module code, not as a calling function.
- [x] 2.3 Make module code live as described above. Done when a function called only from the module array of an imported file is not reported dead.
- [x] 2.4 Keep the watcher rebuild equal to a full build. Done when the incremental-equality test covers a module call that is added, moved and removed.

## 3. Registry and index

- [x] 3.1 Add the capability to the language-support registry, derived from the extractor tables with a behavior check in `language-support.test.ts`. Update the Python text that says quiet means no callers. Done when the registry test passes.
- [x] 3.2 Raise the index schema version only if a stored column changes. Otherwise the extractor stamp re-extracts every file. Done when an index built by 3.9.0 is rebuilt on first use.
   Result: no stored column changed (`isModule` is read from the name), so the schema version stays. The extractor stamp covers the whole analyzer folder, so the next analyze re-extracts every file.

## 4. Prove it

- [x] 4.1 Run the committed comparison script with the same seed. Done when recall on call sites in indexed files is at least 95% on OpenLore and on a fixture that copies repository B's shapes, and precision is no more than 1 point below 3.9.0.
   Result (`scripts/check-call-site-recall.ts`, 150 functions, the same functions on both indexes; main vs this branch):

   | Seed | Recall | Precision |
   |---|---|---|
   | 1 | 91.6% → 97.0% | 92.7% → 93.1% |
   | 2 | 93.7% → 98.8% | 74.7% → 75.2% |
   | 3 | 92.0% → 95.0% | 82.5% → 83.0% |
   | 4 | 88.7% → 98.2% | 90.1% → 90.4% |

   Recall is at least 95% at every seed, and precision never drops. Precision under 95% is the same on main: it comes from synthesized same-name method edges (for example every `X.exists()` call to `TextLineIndex.exists`), not from this change. Repository B shapes fixture: recall 2.4% → 100%, precision 100% → 100%.
- [x] 4.2 Run the Python check with Python's `ast` module as the independent source. Done when no function is absent because of its name, and recall is reported.
   Result (`scripts/check-python-functions.ts`, Python 3.14 stdlib `email`, `asyncio`, `json`, `http`): 1,018 public, 486 private and 251 dunder functions, all found (100% each).
- [x] 4.3 Measure a cold build on OpenLore and the fixtures, 3 runs each. Done when the median time grows by at most 10% and the database by at most 25%, or the owner accepts the measured cost.
   Result (OpenLore, 3 interleaved cold runs, main vs this branch): median 25.0 s → 25.5 s (+2%); database 87.8 MB → 104.9 MB (+19%). Rechecked after the review rounds (`analyze --force --no-embed`, 2 runs): 18.1–18.6 s → 19.2–19.5 s (+5%); database 88 MB → 105 MB (+19%).
