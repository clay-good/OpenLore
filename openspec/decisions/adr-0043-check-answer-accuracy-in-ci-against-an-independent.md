# ADR-0043: Check answer accuracy in CI against an independent source, refining ADR-0038 item 6

## Status

accepted

**Domains**: mcp-quality, cli

## Context

Owner decision 1 of `ROADMAP.md`, approved 2026-12-13. ADR-0038 item 6 measures success by daily
use, and the roadmap cut the call-graph calibration CI job ("proof comes from daily use"). Daily use
cannot show a false answer that nobody notices: 3.9.0 shipped 33 `confirmed` safe-to-change and 12
`confirmed` dead answers for functions with real call sites while every test passed.

## Decision

Check answer accuracy in CI against an independent source, refining ADR-0038 item 6

A CI job with no model, key or network service compares OpenLore's answers with sources that do not
use its graph: the TypeScript compiler on a pinned snapshot of OpenLore's source and on a committed
fixture, Python's `ast` module on a committed fixture, and a replay of 13 breaking and 11 harmless
edits through the real `verify_change` and before-stop hook.

## Consequences

- CI fails on a false `dead` or `safe-to-change` answer, a missed break, a break handed back without
  naming the broken item, a harmless edit handed back, or call-site recall, call-site precision or
  true-absence answers below `bench/accuracy/baseline.json`. A known failure that fails in another
  way also fails.
- The baseline only goes up, and a higher measure must be written into it by the pull request that
  reaches it. A pull request that lowers it (a lower count, a new known failure, a moved snapshot)
  fails unless the owner adds the `accuracy-baseline-lowered` label. So does any change to the
  fixtures, the checker and oracle code (it runs from the pull request's head), or a population the
  graph under test decides (the functions a sample is drawn from, the functions an oracle could not
  locate or judge): the label is the owner's review of that change, not a check of it.
- ADR-0038 item 6 still holds for value: daily use decides which pushed kinds stay. This check is a
  floor for correctness, not a claim of value. The "Not doing" row for the calibration CI job is
  partly restored; the execution-witnessed recall harness stays cut.

> Recorded by openlore decisions on 2026-12-13
> Decision ID: 58a4ee33
> Refines: 35c3f807 (ADR-0038)
