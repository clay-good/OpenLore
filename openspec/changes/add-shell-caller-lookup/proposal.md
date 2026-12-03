# Give any shell a short, exact caller list, if a test shows it is needed

> Priority: P3 (build only if the entry rule passes) · Not built
> Reaches the agent through: `openlore search` in any shell
> Why it helps the agent: for a name that many functions share, one command lists the exact callers and says if the list may be incomplete.

## Problem

This was planned as a main way to get agents to choose OpenLore. The tests do not support that.

| Four tasks where grep is at least half wrong, and OpenLore is exact | Correct |
|---|---|
| Plain Claude | 11 of 12 |
| Today's tools, and new instructions with no early loading (0 of 12 runs used OpenLore on these tasks) | 12 of 12 each |
| `analyze_impact` and `verify_change` loaded early (5 of 12 runs used OpenLore on these tasks) | 12 of 12 |

The agent read the code around each match and removed the wrong ones. Two costs are real but do not
prove value: the median `analyze_impact` answer is 3.1 to 4.4 times the size of grep's output, and no
shell command answers "who calls X". The roadmap's "Not doing" table cut new CLI surfaces, so a new
option also needs the owner's approval.

## What changes

- **Entry rule.** Before any code: at least 6 tasks, each with at least 10 callers across at least 5 files, and a name that several functions share; 5 runs each of plain Claude and of a run given the correct list.
- Build only if plain Claude is wrong in at least 20% of runs, or needs at least twice as many turns. Otherwise delete this change and record the result in the roadmap.
- If built: `openlore search --callers <symbol>` prints one `file:line  caller` per call site, then one coverage line. With `--callers`, the query argument is not needed, and `--specs` or `--explain` is an error.
- Exit codes: 0 for a complete list with callers, 4 for a complete answer with none, 5 for an incomplete answer or an ambiguous name (which lists its candidates), and 1 for an error, as today.

## What does not change

- No new MCP tool or top-level command, and no early tool loading. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- `analyze_impact` keeps its answer. The lookup uses the same caller resolution.

## Limits we disclose

- The CLI pays Node start-up time (about 0.5 s on a busy machine), so it will not be as fast as grep.
- The entry rule can fail. Then this change is deleted.

## Depends on

`fix-unproven-absence-verdicts`, `record-every-call-site`, `index-committed-build-sources`, the agent harness from `gate-releases-on-agent-outcomes` group 2, and the owner's approval of a new CLI option.
