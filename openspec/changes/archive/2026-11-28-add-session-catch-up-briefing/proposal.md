# What changed since the last session, on the first prompt

> Priority: P1 · Built
> Reaches the agent through: the prompt-submitted moment (`orient --inject`), in the same once-per-session block as the slim digest
> Why it helps the agent: a new session starts from what is true now, not from what the agent or the last session's notes assume.

## Problem

Each session starts cold. Between two sessions in one repository, teammates and other agents merge
commits, decisions are recorded or superseded, and remembered facts go stale. The agent learns this
only if it asks (`briefing_since` is opt-in, `--preset full`) or when an old assumption breaks.
OpenLore already has every input: each session's record keeps the head it started at
(`startHead`, `src/core/services/hook-session.ts`), `handleBriefingSince` ranks changed symbols,
the decision store has dates and supersessions, and `recall` knows which memories drifted.

## What changes

- **Remember where the last session ended.** Each write of a session record also writes
  `last-session.json` beside the records: the session id, the head at that write, and the decision
  ledger's size (the decision cursor). Session records are pruned after 7 days; this one file is
  not, so a session after a long gap still has a base. The catch-up base is the head in that file
  when its session id is not the current one.
- **At most 6 lines on the first prompt of a session**, after the slim digest:
  1. The base commit and the number of commits since it.
  2. Up to 3 changed symbols in the tiers `surprising-change`, `hub-change`, or
     `chokepoint-change` from `handleBriefingSince` (tier, name, file), only when its symbol
     changed-set proved the symbol changed or added. Ordinary changes are only counted.
  3. Decisions recorded or rejected after the ledger cursor (id and title), and the decision a
     new record names as superseded.
  4. Remembered facts anchored in a file changed since the base that now read drifted or orphaned
     (count, up to 2 names).
  5. Live peers on the board (count and branch).
- **Silent unless something is notable.** When none of lines 2-5 has a fact, nothing is printed,
  not even line 1. The first session in a repository prints nothing (there is no base).
- **Not assessed is said, once.** When the base is not an ancestor of HEAD (rebase, shallow clone,
  another branch), one line says so with the reason. It never guesses a base.

- **Computed off the prompt's path.** Ranking parses every changed file twice; on a 5-commit range
  of this repository it took 8.8 s. A detached `orient --background-catch-up` worker (a hidden flag,
  like `--background-build`) computes it; the first prompt waits up to 1.5 s, and a result not
  ready then is printed once on a later prompt of the session.

## What does not change

- No new tool, command, preset, or config key. `briefing_since` keeps its name and opt-in preset;
  this change calls its handler in-process.
- `contextInjection.mode: "off"` turns it off. Without a `session_id`, nothing is printed.
- The cursor is a commit, never wall-clock time. Local git only, no LLM, no spec framework needed.

## Limits we disclose

- "Last session" means the newest session record on this machine for this repository. Work done
  on another machine shows only as commits.
- Uncommitted changes from a previous session are not in the commit range. The session ledger
  already reports background changes to files the agent was served.
- On a large diff the catch-up arrives on the second or a later prompt, not the first.
- Live peers are named only beside another fact: alone they are a standing fact, not a change.
- Symbols and memories are assessed only against an index that holds HEAD (built at HEAD, its
  content fingerprint matching the working tree, no source path differing from HEAD); right after a
  merge, before the index is rebuilt, or with source edits in progress, the symbol line says it is
  not assessed and why.
- The decision cursor is a ledger byte offset plus a hash of the ledger's first line, so a replaced
  ledger names nothing.
- A remembered fact that was already stale before the last session is named again when a commit
  since then touched its anchor file; the line says "anchored in files changed since then".
- A worktree seeded from a sibling has no `last-session.json` of its own, so its first session
  gets no catch-up.
- The block counts against the injection token budget. When the task block and the catch-up do
  not both fit, the task block is kept and the catch-up says how many lines were cut.

## Depends on

- `adopt-agent-context-interop` (shipped): the once-per-session delivery in `injectOutput`
  (`src/cli/commands/orient.ts`), keyed in the per-session record.
- Shipped: the per-session record, `handleBriefingSince`, the decision store, memory anchor
  verdicts, the peer board.
