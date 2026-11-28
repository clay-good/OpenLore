# Certified Scale Envelope

OpenLore certifies the `ci-small-v1` tier: the deterministic, measured
`certified-scale-typescript-v1` fixture with 24 files, 1,721 source bytes, 1 language, and 24
expected symbols. The authoritative machine-readable record is
[`benchmarks/certified-scale-v1.json`](../benchmarks/certified-scale-v1.json); regenerate its
measured observations with `npm run measure:certified-scale`.

## Certified objectives

| Surface | Certified ceiling |
|---|---:|
| Cold analyze | 5,000 ms |
| Warm query | 100 ms |
| Single-file publication | 10,000 ms |
| Peak memory | 536,870,912 bytes |

## Published observations

All values below are **measured**, not extrapolated. They were observed on 2026-08-23 with
`darwin-arm64-node-26.7.0`: darwin 25.6.0, Apple M4, 10 logical CPUs,
34,359,738,368 bytes of memory, and Node.js 26.7.0. The source command was
`npm run measure:certified-scale`.

| Operation | Metric | Observation | Label |
|---|---|---:|---|
| cold | elapsed | 609.43 ms | measured |
| warm | elapsed | 2.051 ms | measured |
| edit | elapsed | 4,887.198 ms | measured |
| add | elapsed | 4,606.903 ms | measured |
| delete | elapsed | 4,536.25 ms | measured |
| rename | elapsed | 4,525.402 ms | measured |
| peak-memory | maximum-resident-set | 231,964,672 bytes | measured |

Certification also requires all 9 registered `semantic-answer-v1` equivalence rows to pass via
`npm run test:equivalence`. CI checks those outcomes and this document's exact agreement with the
manifest; it does not treat machine-specific wall-clock observations as portable thresholds.

## Beyond the certified tier

Repositories larger or more complex than this fixture remain supported on a **best-effort**
performance basis. The certified objectives above do not apply until a larger tier has a complete
cold, warm, edit, add, delete, rename, and peak-memory matrix plus a passing equivalence suite.

## Early cutoff on a formatting-only commit

The watcher stops at a changed file whose fact digest is unchanged (change:
`add-incremental-early-cutoff`). Measured on 2026-11-28 on darwin 27.2.0, Apple M4, 10 logical
CPUs, Node.js 26.12.1, with this repository at the parent of commit `f0264a58` (233 tracked
`src/**/*.ts` files, indexed by `openlore analyze --no-embed`), applying that commit's
formatting-only edit of `src/core/services/edge-store.ts` (one added blank line). Both rows use the
same build; the second bypasses the cutoff for that file and runs the unchanged full path.

| Path | Caller files parsed | Files marked stale | Elapsed |
|---|---:|---:|---:|
| With cutoff | 0 | 0 | 1,224 ms |
| Without cutoff | 40 | 19 | 3,279 ms |

After the cut-off update, every graph table (nodes, edges, classes, inheritance edges,
control-flow rows, stale region) equals `openlore analyze --force` on the same tree.

The same comparison on today's tree (`origin/main` at `23cf14c22`: 14,078 nodes, 40,644 edges),
for a one-line comment added at the top of each of the two largest files:

| Edited file | Path | Caller files parsed | Files marked stale | Elapsed |
|---|---|---:|---:|---:|
| `src/core/services/edge-store.ts` | With cutoff | 0 | 0 | 4,095 ms |
| | Without cutoff | 40 | 231 | 7,205 ms |
| `src/core/analyzer/call-graph.ts` | With cutoff | 0 | 0 | 6,446 ms |
| | Without cutoff | 40 | 213 | 13,470 ms |

After each cut-off update, all six graph tables equal `openlore analyze --force` on the edited tree.
