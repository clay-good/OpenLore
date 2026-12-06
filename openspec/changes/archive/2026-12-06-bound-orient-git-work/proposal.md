# Give `orient` a fixed number of git processes for provenance

> Priority: P1 · Built (PR #855)
> Reaches the agent through: `orient` and spec search, in the MCP server and in the CLI
> Why it helps the agent: the first lookup is fast enough to use, even with many decision files.
> Evidence (2026-11-30, OpenLore 3.9.0): OpenLore's own source; repository B, a private TypeScript application of about 1,300 source files; repository C, a private Python project of about 1,150 source files. Private code is never committed: tests reproduce its shapes in fixtures.

## Problem

`openlore orient "fix config loading"`, three runs each, on a busy machine:

| Repository | Time | git processes |
|---|---|---|
| OpenLore | 14.4–14.9 s (`--lean`: 2.1–2.3 s) | 595 |

Re-measured 2026-12-06 on this branch's base, same machine: **611 git processes, 6.3–9.6 s**. The table above is the original evidence and is kept as recorded.
| repository C | 2.7–2.8 s | 13 |
| repository B | 1.5 s | 4 |

On OpenLore, `reviewedFileContentProvenance` (`served-content.ts`) ran 198 times, each with up to
three git processes. 160 calls came from `loadCorpusDecisions` (`constraint-ledger.ts`) and 35 from
`loadDecisionInvariants` (`architecture/rules.ts`). A profile showed mostly process start-up and
waiting.

## What changes

- One batched provenance read per request: resolve the request's git frame once — the repository prefix (`git rev-parse --show-prefix`, because git reports paths relative to the repository root whatever the cwd) and the base (`resolveBaseRef` may try up to seven references) — then run one `git status --porcelain=v1 -z` and one `git diff --name-only --no-renames -z <base>` over the paths themselves, and classify each path in memory. `git status` and `git diff` do not accept `--pathspec-from-file` (git 2.54 exits 129), and passing folders keeps the command line short on Windows. `--no-renames` is needed because with rename detection on a renamed file is listed only under its new name, while the per-path `git diff --quiet <base> -- <old>` saw the deletion.
- A file is matched by exact path. A directory (the spec corpus root) is matched by path prefix. With `-z`, git does not quote paths; they are compared as repository paths, in every spelling git may report a name under — on macOS `core.precomposeunicode` makes git's output precomposed while `readdir`, which both corpus loaders build their paths from, returns the raw decomposed entry.
- Every per-file call site uses it. The single-file function becomes a batch of one.
- A request's first read is no wider than the batch that asked for it — a path is named in the pathspec itself rather than by its parent, so a question about `openspec/specs` does not read `openspec/decisions` beside it — and a tool with one provenance question pays what it paid before. Past 64 entries the set is rolled up a level at a time, so 200 files in `openspec/decisions` become that one folder, and to the analyzed root only when nothing is left to roll up; rolling up does not change a label. A later question outside the pathspec widens the read once, and every question after it is answered from that. At most two reads git answered, per analyzed root.
- The two reads run concurrently: `git status` needs no base ref, so it starts before the frame is resolved. The per-path code skipped its diff when `git status` already showed the path dirty; a batched read cannot short-circuit on one path's answer, so the saving is taken as concurrency instead.
- A write drops the read, so no request reports fresh bytes as reviewed. Process-wide rather than request-scoped: a daemon serves requests concurrently, so a write by one request must also end the reuse of a read another request is holding.
- A path the batch cannot classify is `local-unreviewed`, as today. The result is kept for one request only, and a read git could not answer is not kept at all: the next question reads again rather than inheriting the failure, so one transient failure cannot quietly label the rest of the request.
- A path shape with no sound reading in the analyzed root's frame — absolute, climbing out of the root, or carrying pathspec magic — is `local-unreviewed`. Two of those three could previously answer `reviewed-corpus`: an absolute path, and `:(exclude)<path>`, which did so for a corpus with local edits by excluding the very path it asked about. A path climbing out already answered `local-unreviewed`. "Absolute" is judged in the running platform's own terms, so a drive-letter or UNC path is refused on Windows, where it really is absolute, and treated as an ordinary file name on POSIX, where it is one.

## What does not change

- Each path keeps its current label, except the two unsound path shapes named above. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- No provenance check is skipped to save time.

## Limits we disclose

- Node start-up is not changed (about 0.5 s on a busy machine).
- Other git work in `orient` is measured as a baseline, not bounded here.
- A request with exactly ONE provenance question spends one git process MORE than the per-path code did: four rather than three, because resolving the frame costs a `rev-parse --show-prefix` the per-path form never needed — it compared exit codes, not paths, so it had no frame to be wrong about. Measured on the prompt hook, three runs each: 3 git / 1.15–1.22 s before, 4 git / 1.14–1.20 s after. The wall time does not move, because the two reads now run concurrently, and the extra process is what buys the frame correctness below a repository root.
- Past 64 pathspec entries the read widens by one directory level at a time, and to the analyzed root if it cannot roll up. Labels do not change; only the read's width does.
- The read is dropped at the two atomic-write funnels — which carry the spec, ADR and index writes a request makes — and at the two non-atomic `writeFile`s in `change.ts`. A repository-content write that reaches none of those does not drop it.
- A write and a failed read each cost an extra read, so "at most two" bounds a request that neither writes nor fails, per analyzed root. A request spanning two analyzed roots reads up to twice for each.
- Each read carries a 10-second timeout and a 64 MB output buffer. A repository that cannot answer inside either is `local-unreviewed` for the paths that asked, which is the fail-closed direction, and the next question retries rather than inheriting it.
- A FILE is additionally checked against its own mtime, so a save by any other process after the read is seen. One `stat`, no process. A DIRECTORY is not: a file deep inside one can change without the directory's mtime moving, and walking the tree would cost more than the read it is checking. A filesystem with coarse mtime granularity can also hide a write inside its resolution.
- Every git command the check runs carries a time budget: 10 s for a read, 2 s for the frame, which answers in constant time. A request pays for at most two failed reads before it stops asking and answers `local-unreviewed`.
- A read describes one instant. An edit another process makes mid-request is not seen; only the request's own writes drop the read. Request scope is chosen because it cannot mis-attribute across the concurrent requests a daemon serves, not because it is instantaneous within one.

## Depends on

Nothing.
