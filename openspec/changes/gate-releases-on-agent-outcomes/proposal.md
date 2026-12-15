# Check accuracy in CI, and agent results before a release claims value

> Priority: P0 (group 1); groups 2-3 need the owner · Group 1 built (ADR-0043); group 2 harness built (tasks 2.1, 2.3, 2.4; no paid run yet; 2.2 waits for the owner's replay of the saved runs); group 3 not built
> Reaches the agent through: nothing at run time; it decides which facts and claims ship
> Why it helps the agent: OpenLore is judged on correct answers and real outcomes, not on features or messages sent.

## Problem

The current tests passed while these failures shipped. Past agent benchmarks limited MCP servers,
but a user's hooks, plugins, skills and guidance could still reach the baseline
(`bench-agent.ts:268-269`), and the WITH arm got an extra system-prompt nudge (`:278-286`). Its
scorer is a substring match (`:210-213`).

Scoring can hide harm. The first contract score was 0 of 4 for plain Claude and 4 of 4 with
OpenLore, because it accepted the word "breaking". Reading the answers showed 0 of 4 fixes in each
group, and that all four OpenLore answers repeated a false fact. The 60-run test had six more
scoring errors: two grep commands counted as OpenLore use, and four correct review answers scored
as misses.

| Test | What it can show |
|---|---|
| Compiler comparison | Missed callers, and false "safe" answers |
| 13 breaks and 11 harmless edits | All 13 were found, and `tsc` was silent on 7; 2 harmless edits raised a finding |
| Edit runs with and without OpenLore | Fixes, true warnings, repeated false statements, time and cost |

**Owner decision.** The roadmap's "Not doing" table cut the call-graph calibration CI job and recall
harness ("proof comes from daily use", ADR-0038 item 6). Daily use cannot show a false answer that
nobody notices. Group 1 brings back a small CI check, so it needs a decision that refines item 6.

## What changes

- **Group 1, CI with no model or key:** the compiler comparison on a pinned snapshot of OpenLore's source and on committed fixtures; a Python fixture checked with Python's `ast` module; the 24-edit replay. A fixed seed, and at most 10 minutes.
- The recall baseline is a committed file that can only go up. Lowering it needs the owner's review in the pull request.
- **Group 2, agent runs a maintainer starts by hand** (paid, never in CI), reusing `src/bench/preregistered-rule.ts`. The baseline is isolated: `.claude/` and `.codex/` are removed from the clone, `openlore` is removed from `PATH`, user settings are not loaded, and the session's init and hook events are checked. A planted case of each must stop the run.
- Each run reports four results: a fix (a held-out test passes and the call still exists), a true warning, a repeated false statement, and extra turns. Time and cost are reported too. Tool use counts only an `mcp__openlore__` tool or a command whose program is `openlore`.
- Deterministic scoring comes first. A person reads every miss and a fixed sample of passes, and any correction is shown as a second score beside the first.
- **Group 3, release rule:** a claim of agent value (in the README, CHANGELOG, release notes, docs or plugin text) needs at least 10 paired runs per task class, a sign-test p-value below 0.05 for the benefit, no repeated false statement, median extra time at most 10 s, and median extra cost at most 15%. It names the client, models and repositories.

## What does not change

- Nothing is sent from a user's machine. Private repositories are never committed. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- This change does not decide the default tool set; ADR-0039 does.

## Limits we disclose

- Small samples can show harm. They cannot prove a small benefit.
- The compiler comparison can miss dynamic imports, so a reported extra caller is checked by hand.
- Runs on a private repository write results only to an ignored folder. `bench/results` refuses them.

## Depends on

The owner decision above. The local scripts and raw results of the 2026-11-30 evaluation are kept outside git; port the scripts, never the raw transcripts.
