# Design: the second source for absence

> Evidence (2026-11-30, OpenLore 3.9.0): OpenLore's own source; repository B, a private TypeScript application of about 1,300 source files; repository C, a private Python project of about 1,150 source files. Private code is never committed: tests reproduce its shapes in fixtures.

## Three drafts, tested on every function

A scratch prototype ran each draft on 7,841 functions and methods in OpenLore and repository B. The
TypeScript compiler's references were the check, and test files counted as uses. 85 had no real use.

| Draft | Allowed although the compiler found a reference | Unused functions still allowed | Unused methods still allowed |
|---|---|---|---|
| 1. Skip a file that declares the same name | 37 | 46 of 50 | 17 of 35 |
| 2. Also count destructured and renamed imports, and same-name strings | 4 | 43 of 50 | 16 of 35 |
| 3. Also search files that declare the same name | 3 | 38 of 50 | 16 of 35 |

Draft 1 looked reasonable and was unsafe. Traced examples in OpenLore:
`const { factCacheDisabledByEnv } = await import(...)` and `installPreCommitHook as installDriftHook`.

The 3 left in draft 3, read by hand:

| What the compiler found | Rule |
|---|---|
| A member of an interface (`chunkContent` in `src/types/pipeline.ts`), and test stubs | A use. Changing the method can break the interface |
| A re-export in an index file, and comments | The re-export is a use. The comments are not |
| A link in a comment (`buildImportMap`) | Not a use. `confirmed` is correct |

## The rule

| Occurrence of the name | Counts as a use? |
|---|---|
| The declaration itself | No |
| Inside the symbol's own body (recursion) | No |
| A comment, where the parser identified it | No |
| A plain import of the name, unrenamed | No; the calls that follow it count |
| A call already resolved to this symbol by the graph | No; it is already counted as a caller |
| A renamed import, a re-export, a destructured binding, a dynamic import | Yes |
| An object key, an interface or base-class member, a same-name string | Yes |
| Any other identifier, including in a file that declares the same name | Yes |
| A call from module code in a file that OpenLore cannot show is loaded | Yes |
| The symbol is a Python dunder method, or overrides or implements a type outside the index | Always `unverifiable` |
| Any match in a language OpenLore cannot parse, including comments and strings | Yes |

1. Search tracked source files, and untracked files that git does not ignore, including files the
   index skipped. Read files as bytes, so a NUL byte cannot hide a match. List them with
   `git ls-files -z` through `gitPathArgs`, run from the indexed directory, so paths match the index
   even when it is a subfolder of the repository.
2. One exception: in TypeScript and JavaScript, a module-level declaration that is not exported is
   searched in its own file and in test files only (a test may reach it by name, as `rewire` does). No other language gets this exception: Go, Rust and others share
   names across files in ways a file boundary does not show.
3. If anything counts as a use, or the search is incomplete, the answer is `unverifiable`.

The interface-member and re-export rules were added after draft 3, so the combined rule has not been
measured. Task 4.3 measures it.

## Where the rule applies

| Answer | Today | After |
|---|---|---|
| `verify_claim` `dead` | `confirmed` from reachability alone | Also needs zero uses |
| `verify_claim` `safe-to-change` | `confirmed` on zero resolved callers | Also needs zero uses, and not a liveness root |
| `verify_claim` `tested` | `refuted` when no test calls or reaches it | `unverifiable` when a test file has an unexplained use |
| `verify_claim` `endpoint-consumed` | `refuted` on zero matched clients | `unverifiable` when the path is mentioned |
| `analyze_impact` | `complete: true`, "refactor freely", low risk | `complete: false` with the uses, and no such advice |
| `blast_radius` | Copies the risk level | Copies the new result |
| `find_dead_code` | High-confidence dead | Not high confidence when uses exist |
| Leaf and low-risk lists (`full` preset) | "safe to delete after confirmation" | Not said when uses exist |
| Contract and federation findings | "no caller in this repository" | "no matched caller found", with the mentions |

## Cost

The plan was a stored occurrence index. The built version searches the working tree at query
time instead (decision a3b449fd): one search covers every name a query asks about, it reads tracked,
untracked and skipped files as they are now, so nothing can be stale, and it stops at 2 seconds or
200,000 files with an `unverifiable` answer that names the limit. On OpenLore, `find_dead_code` takes
396 ms (median of 5; was 224 ms on 3.9.0), far inside the 2-second budget of task 2.3.

## Why not only fix the graph

`record-every-call-site` adds missing edges. It cannot show that no other kind of edge is missing.
This check does not depend on the graph, so a new extractor gap gives `unverifiable`, not a false
answer.

## Limits

The compiler check covers TypeScript only. It can count a comment link as a reference, and it
misses some dynamic imports. Python and other languages need fixtures with an independent check
(Python's own `ast` module for Python).
