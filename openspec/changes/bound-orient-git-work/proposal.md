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
| repository C | 2.7–2.8 s | 13 |
| repository B | 1.5 s | 4 |

On OpenLore, `reviewedFileContentProvenance` (`served-content.ts`) ran 198 times, each with up to
three git processes. 160 calls came from `loadCorpusDecisions` (`constraint-ledger.ts`) and 35 from
`loadDecisionInvariants` (`architecture/rules.ts`). A profile showed mostly process start-up and
waiting.

## What changes

- One batched provenance read per request: resolve the request's git frame once — the repository prefix (`git rev-parse --show-prefix`, because git reports paths relative to the repository root whatever the cwd) and the base (`resolveBaseRef` may try up to seven references) — then run one `git status --porcelain=v1 -z` and one `git diff --name-only --no-renames -z <base>` on the smallest set of folders that hold the paths, and classify each path in memory. `git status` and `git diff` do not accept `--pathspec-from-file` (git 2.54 exits 129), and passing folders keeps the command line short on Windows. `--no-renames` is needed because with rename detection on a renamed file is listed only under its new name, while the per-path `git diff --quiet <base> -- <old>` saw the deletion.
- A file is matched by exact path. A directory (the spec corpus root) is matched by path prefix. With `-z`, git does not quote paths; they are compared as repository paths.
- Every per-file call site uses it. The single-file function becomes a batch of one.
- A request's first read is no wider than the batch that asked for it — a path is named in the pathspec itself, never by its parent, so a question about `openspec/specs` does not read `openspec/decisions` beside it — and a tool with one provenance question pays what it paid before. A later question outside that pathspec widens the read once, and every question after it is answered from that. Two reads per request.
- The two reads run concurrently: `git status` needs no base ref, so it starts before the frame is resolved. The per-path code skipped its diff when `git status` already showed the path dirty; a batched read cannot short-circuit on one path's answer, so the saving is taken as concurrency instead.
- A write the request itself makes drops the read, so no request reports its own fresh bytes as reviewed.
- A path the batch cannot classify is `local-unreviewed`, as today. The result is kept for one request only, and a read git could not answer is not kept at all: the next question reads again rather than inheriting the failure, so one transient failure cannot quietly label the rest of the request.
- A path shape with no sound reading in the analyzed root's frame — absolute, climbing out of the root, or carrying pathspec magic — is `local-unreviewed`. Both shapes could previously answer `reviewed-corpus`, and `:(exclude)<path>` did so for a corpus with local edits by excluding the very path it asked about.

## What does not change

- Each path keeps its current label. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- No provenance check is skipped to save time.

## Limits we disclose

- Node start-up is not changed (about 0.5 s on a busy machine).
- Other git work in `orient` is measured as a baseline, not bounded here.
- Each read carries a 10-second timeout and a 64 MB output buffer. A repository that cannot answer inside either is `local-unreviewed` for the paths that asked, which is the fail-closed direction, and the next question retries rather than inheriting it.
- A read describes one instant. An edit another process makes mid-request is not seen; only the request's own writes drop the read. Request scope is chosen because it cannot mis-attribute across the concurrent requests a daemon serves, not because it is instantaneous within one.

## Depends on

Nothing.
