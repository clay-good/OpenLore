# Comment and format edits stop marking the index stale

> Priority: P1 · Built (a false "stale" flag costs trust the way a wrong grep result would)
> Reaches the agent through: the after-edit moment (the index is current sooner, with no false stale flags), and the freshness note on every tool response
> Why it helps the agent: after an edit that changed no structure, answers stay fresh and the agent is not told to re-orient for nothing.

## Problem

The watcher (`McpWatcher.handleBatch` in `src/core/services/mcp-watcher.ts`) skips a changed file
only when its bytes are identical. Any real byte change, even one comment, runs the full
reverse-dependency closure: caller files are parsed again, and files past the work budget
(`spendClosureBudget` in `src/core/analyzer/incremental-closure.ts`) are marked stale. A large
formatting commit can spend the whole budget and leave files flagged stale for no reason.

The freshness lease (`src/core/services/mcp-handlers/epistemic-lease.ts`) sets
`repoMovedSinceOrient` on every HEAD move and moves `fresh` to `degraded`. A comment-only commit
degrades the agent's freshness signal exactly like a refactor does.

## What changes

- **A per-file fact digest.** `src/core/analyzer/fact-digest.ts` (new) hashes, with byte positions
  left out: the file's Pass-1 facts (symbols, class membership, signatures, async flag,
  docstrings, call sites by callee name and call type, control-flow shape, imports), the exact
  output of the readers that build other files' import bindings from its raw text, and a skeleton
  of its parse tree (every token, the tree shape, and whether two tokens are separated by a line
  break; only indentation and blank lines between statements and line-isolated comments between
  statements are left out). Files
  extracted out of markup, files with parse errors, and budget overruns carry no digest.
- **Cutoff, for an eligible file only.** If the digest equals the stored digest, the watcher moves
  only that file's positions (node spans, the lines of its own edges, control-flow rows) and sets
  its content hash and digest: no relation is rewritten, no caller is parsed, no rebinding
  discovery, no stale flags. A file is eligible only when the route readers find no route in it,
  it is not stale, it has no synthesized (other than CHA dispatch), HTTP, contract, or cross-file
  inheritance relation, and no other member of the same batch relies on it to rebuild a shared
  caller or a consumer. Otherwise today's path runs unchanged. The byte-identical skip stays as
  the first, cheaper gate.
- **Stored with a version stamp.** The digest and an algorithm version live in the edge store
  (`src/core/services/edge-store.ts`, table `file_fact_digests`), keyed to the indexed content
  hash. A version mismatch returns no stored digest; digests of different versions, or from a
  different extractor, are never equal.
- **The lease tells the two kinds of movement apart.** When HEAD moved and it is proven that every
  file the commits changed lies in the index, matches HEAD, is indexed at those bytes, and that
  the index's structure fingerprint (every file's fact digest, plus the relations a digest cannot
  vouch for) equals the orient baseline, the note says "repo moved; extracted structure unchanged"
  with the checked commit, and the state is not moved from `fresh` to `degraded`. HEAD must
  descend from the orient commit. The proof runs again whenever HEAD, the git index, the store, or
  a changed file moves, and every 30 s; the fact that HEAD moved is always stated.
- **One implementation.** `openlore analyze` stores the digests with the same function
  (`factDigestOf`), from the extraction it already runs.

## What does not change

- No new tool, command, config key, or tuning constant. `repoMovedSinceOrient` keeps its name and
  still becomes true on every HEAD move.
- Anchored memory is untouched: `hashSpan` in `src/core/decisions/anchor.ts` is not normalized, so
  a comment inside an anchored function still marks that memory as drifted.
- A structural edit (signature, symbol, call, import) produces the same graph as today; an
  eligible file pays one extra extraction to find out.
- Local, deterministic, no LLM. No spec framework is involved.

## Limits we disclose

- The digest is only as complete as what it hashes. The eligibility gate keeps out the readers it
  cannot vouch for (routes, contracts, synthesized relations); the guard is the convergence tests:
  after cutoff the graph must equal the graph from `analyze --force`.
- A body edit that changes any token does not cut off.
- Cutoff decides only whether to propagate. It never recomputes part of a dependent.
- Digests from another OpenLore build never match: after an upgrade, the first edit of each file
  takes the full path until `openlore analyze` runs.

## Depends on

Nothing. It builds on the shipped watcher closure, edge store, and freshness lease.
