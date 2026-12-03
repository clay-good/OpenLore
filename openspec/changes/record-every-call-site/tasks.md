# Tasks — record calls made outside named functions, and Python private functions

## 1. Nodes and edges

- [ ] 1.1 Add the module caller for TypeScript and JavaScript. Test: `call-graph.test.ts`. Done when a module array, a top-level call and an anonymous `.action()` callback give edges at the right lines, and the node id set of OpenLore's own graph is unchanged apart from the new module callers.
- [ ] 1.2 Do the same for Python, and remove the underscore rule in `call-graph.ts` and `signature-extractor.ts`. Done when the 10-line Python fixture has three nodes and two edges, and `__call__` and `__eq__` methods are nodes.
- [ ] 1.3 Review every `findEnclosingFunction` call site outside tests. Done when each one uses the module caller, or is a message or dispatch site that keeps `unattributed-caller`, or is listed as a disclosed gap for its language.

## 2. Readers

- [ ] 2.1 Exclude the module caller from hub, god-function, entry-point, dead-code, coverage-gap, clone, leaf and low-risk candidates, from search indexes and `orient` ranking, from symbol continuity and from the public surface. Done when a test for each fails without the exclusion.
- [ ] 2.2 Name it as "module code in <file>" in briefings and caller lists. Done when the before-edit caller line counts it as module code, not as a calling function.
- [ ] 2.3 Make module code live as described above. Done when a function called only from the module array of an imported file is not reported dead.
- [ ] 2.4 Keep the watcher rebuild equal to a full build. Done when the incremental-equality test covers a module call that is added, moved and removed.

## 3. Registry and index

- [ ] 3.1 Add the capability to the language-support registry, derived from the extractor tables with a behavior check in `language-support.test.ts`. Update the Python text that says quiet means no callers. Done when the registry test passes.
- [ ] 3.2 Raise the index schema version only if a stored column changes. Otherwise the extractor stamp re-extracts every file. Done when an index built by 3.9.0 is rebuilt on first use.

## 4. Prove it

- [ ] 4.1 Run the committed comparison script with the same seed. Done when recall on call sites in indexed files is at least 95% on OpenLore and on a fixture that copies repository B's shapes, and precision is no more than 1 point below 3.9.0.
- [ ] 4.2 Run the Python check with Python's `ast` module as the independent source. Done when no function is absent because of its name, and recall is reported.
- [ ] 4.3 Measure a cold build on OpenLore and the fixtures, 3 runs each. Done when the median time grows by at most 10% and the database by at most 25%, or the owner accepts the measured cost.
