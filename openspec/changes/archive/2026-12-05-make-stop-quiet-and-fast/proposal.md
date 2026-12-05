# Make the stop check fast, and hand back only a break the agent can act on

> Priority: P0 · Built and archived 2026-12-05
> Reaches the agent through: the before-stop hook, in Claude Code and Codex
> Why it helps the agent: it spends an extra turn only on an exact, open break, and the user line stays short.
> Evidence (2026-11-30, OpenLore 3.9.0): OpenLore's own source; repository B, a private TypeScript application of about 1,300 source files; repository C, a private Python project of about 1,150 source files. Private code is never committed: tests reproduce its shapes in fixtures.

## Problem

Measured on 3.9.0, three runs each, on a busy machine (load about 30):

| Case | Time | Output |
|---|---|---|
| OpenLore, no changes | 13.1–13.4 s | Not fully assessed: `architecture` |
| repository B, no changes | 4.9–5.1 s | Not fully assessed: `check_spec_drift` |
| One comment added | 9.6–15.6 s | OpenLore also showed two spec warnings, one about an unrelated missing file |

In the 24-edit test, every receipt listed `check_spec_drift` as incomplete, and that repository has
no specs: "no spec source" returns an error (`analysis.ts:437`) that `blast-radius.ts:492` and
`verify-change.ts:552` read as a failed check. The harmless edits also showed "Test runs are not
observed" on the user line.

In the edit runs, 7 of 8 OpenLore runs on the layering and required-parameter tasks got a hand-back
for a signature change. In the six read in full, the agent had already updated every caller it
named. The action was `fix` (`hook.ts:722`), there was nothing to fix, and each cost a turn. Plain
Claude passed the same 8 runs. Today a `public_surface` consumer is a caller of the old name, with no
check that its call fits the new signature (`public-surface.ts:374-420`).

The session's start commit is the base (`sessionBaseline`, `hook.ts:297`), so files that were
already dirty before the session look like the agent's own changes.

## What changes

- **Hand back only an exact, open break.** An export or signature finding is handed back with `fix` only when a known use is incompatible with the new declaration: its argument count is checked with the same rule as `edit-arity-mismatch` (`edit-verdict.ts`).
- A use that cannot be checked is handed back with `decide` and names the line: spread arguments, a changed parameter type, or an unexplained use from `fix-unproven-absence-verdicts`. It never gets `fix`.
- When every known use fits and nothing is unexplained, the finding stays on the user line, unless the symbol is published or is a declared contract. Then it is raised (ADR-0038 item 5). One action per finding, the first that applies: `fix`, then `raise`, then `decide`.
- **What "changed" means**: at the session's first hook, record the content hash of each dirty file — unless that first hook is the stop itself, which could only record the tree AFTER the session's work and so records nothing. At stop, the session's changes are files whose content differs from that record, plus commits since the session started. Shell edits, generated code and `git apply` count. A file that was dirty before and is unchanged does not, and its findings are withheld only for the checks whose finding its own content causes.
- **Nothing changed, nothing runs.** With no change and no open item, the hook prints nothing and does not load the graph. It still records the run.
- **Not applicable is not incomplete.** A check with no input (no spec source, no rules file, no contract) is not listed in `checksIncomplete`.
- Notices with no action leave the user line and go to `openlore status`.

## What does not change

- Every break the replay injects is still found (the replay covers 6 breaks and 8 harmless edits; see task 3.3 for what it does not cover). No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- The rules for exact findings, the user line, the once-per-session rule and the `stop_hook_active` guard stay as they are.

## Measured profile (task 3.1)

Measured 2026-12-05 in-process on this branch. OpenLore itself, 25 changed files (`verify_change`
end to end: 25.6 s). The fixture stands in for repository B (200 files, 2,000 functions): the
`hook-latency.test.ts` p95 of the whole `before-stop` moment.

| Part | OpenLore, 25 files | Measured cause |
|---|---|---|
| `structural_diff` | 15.7 s | Re-parses every changed file at the base and at HEAD — about 0.6 s per file here, and it is the only part that scales with the diff this steeply. |
| architecture rules | 4.2 s | `loadArchitectureRules`, of which 3.3 s is `loadDecisionConstraintState` and ~0.9 s the decision invariants: it reads the whole decision corpus and returns **zero** rules, because OpenLore declares none. |
| `blast_radius` | 3.4 s | Loads the index, spec corpus and test selection. |
| `public_surface` | 2.0 s | One export census over the index. |
| `service_contract` | 0.2 s | Under the 0.5 s line. |
| Fixture, no change | 0.067 s (p95) | The early exit: the graph is never loaded. |
| Fixture, one edit | 0.74 s (p95) | One file re-parsed at both revisions. |

`architecture` is **not** incomplete on OpenLore on this branch: `loadArchitectureRules` returns
`assessmentComplete: true` with no rules, so the check is inert and complete. The 3.9.0 line "Not
fully assessed: `architecture`" is not reproducible here; what is reproducible is its 4.2 s cost for
no rules. Cutting that cost is not in this change: it is recorded for a follow-up.

## Limits we disclose

- "Published" follows the table in the requirement. When it cannot be decided, the symbol counts as published.
- Another session that edits the same worktree at the same time cannot be told apart. Its edits count as changes, and the receipt says the worktree had more than one session.
- Time limits are checked on the `hook-latency.test.ts` fixture with its CI multiplier. Times from other repositories are recorded, not enforced.

## Depends on

`fix-unproven-absence-verdicts` (unexplained uses) and `record-every-call-site` (callers the graph misses today). The 24-edit fixture comes from `gate-releases-on-agent-outcomes` task 1.2.
