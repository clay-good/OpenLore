# Tasks — give any shell a short, exact caller list, if a test shows it is needed

## 1. Entry rule

- [ ] 1.1 Write the tasks and rule, then run them. Done when the raw results are saved and the rule says build or delete. Ask the owner before paid runs.

## 2. Lookup (only if the rule passes)

- [ ] 2.1 Add `--callers` to `openlore search`. Test: `search.test.ts`. Done when every exit code, an ambiguous name, unexplained uses and the option conflicts are covered.
- [ ] 2.2 Measure it. Done when the warm p95 on OpenLore is at most 1.5 s on the CI runner, and the median output is at most 1.5 times the size of `git grep -n -w <name>` on the same tasks.
