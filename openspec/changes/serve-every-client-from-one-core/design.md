# Design: one core, two ways to reach the agent

```text
            shared checks: findings, actions, proof
               |                    |
   the agent asks                OpenLore tells
   MCP tools, shell              hook adapters
   any client                    Claude Code, Codex
```

- **The agent asks.** This works in any MCP client and any shell. The agent must choose to call.
- **OpenLore tells.** This works only where a client has events. Each adapter is small and tested
  on its own. It may translate events, remove repeats, fit the budget and choose what to hand back.

A new client gets MCP first, and hooks only after a real run proves them. A gateway, a background
agent or a proxy that adds text would add a service and a new trust problem, so none is planned.

## What each client supports

Read on 2026-11-30. Some facts came from page summaries, so task 1.1 checks every row again.

| Need | Claude Code | Codex |
|---|---|---|
| MCP server over stdio | Yes | Yes (`config.toml`) |
| Server instructions | Loaded at start; they help the model decide when to search for tools | Read at start; the page advises that the first 512 characters stand alone |
| Tools hidden behind search | Yes, by default on current models | Not stated |
| Load one tool early | `_meta["anthropic/alwaysLoad"]` | Not stated |
| Text before an edit | `PreToolUse` | `PreToolUse` on `apply_patch` |
| Text after an edit | `PostToolUse` | `PostToolUse` |
| Text on the first read of a file | `PostToolUse` on `Read` | No file-read hook is documented |
| Continue at stop | `block` with a reason, and `stop_hook_active` | The same; the reason becomes a new prompt |
| Hook trust | Follows Claude Code settings | The user reviews each hook; a changed hook is skipped until reviewed again |
| Guidance file | `CLAUDE.md` | `AGENTS.md`, 32 KiB in total by default |

Sources: `code.claude.com/docs/en/mcp` and `/hooks`; `learn.chatgpt.com/docs/hooks`,
`/docs/extend/mcp` and `/docs/agent-configuration/agents-md`; and the MCP specification pages for
tools, resources, prompts and discovery.

MCP tool annotations are hints. Clients must treat them as untrusted unless the server is trusted,
so no safety rule depends on them.

## Codex replay (OpenLore 3.9.0)

The payloads were built from Codex's documentation. No real Codex session ran.

| Moment | Result |
|---|---|
| Before an edit, bad import | Nothing. `pendingEdit` reads Claude Code's edit fields, not the patch |
| After the edit | The bad import was named |
| Stop | One `block` with the finding |
| Stop again with `stop_hook_active: true` | `{}`, so it did not loop |

## Choice test: 60 runs, and no new setup passed

Claude Code with Sonnet 5.5 ran 5 tasks, 3 times in each setup, with hooks off. Four were caller
tasks, picked by a fixed rule: grep is at least half wrong, and OpenLore is exact. One was a review
with four planted problems. The rule was set before the run: use in at least 8 of 15 runs, no score
below plain Claude on callers or review, and at most 10% more cost.

| Setup | Runs that used OpenLore | Callers | Review, first score | Review, corrected | Cost |
|---|---|---|---|---|---|
| Plain Claude | 0 | 11 of 12 | 10 of 12 | 11 of 12 | $0.50 |
| Today's tools | 0 (first counted as 2) | 12 of 12 | 9 of 12 | 10 of 12 | $0.53 |
| New instructions and `verify_change` | 3 | 12 of 12 | 12 of 12 | 12 of 12 | $0.58 (+16%) |
| The same, with 2 tools loaded early | 8 | 12 of 12 | 11 of 12 | 12 of 12 | $0.61 (+22%) |

- **The verdict is HOLD.** The first new setup fails on use and cost; the second fails on cost. The
  rule was not changed after the results, so early loading is not in the plan.
- **Corrections, from reading the answers.** Two "uses" were grep commands that named the
  `.openlore` folder. Four review misses were errors in the text matching. The three real misses
  were answers that warned about clients but never named the client file.
- **What is promising.** All 6 review runs with `verify_change` and the new instructions called it.
  The test changed both at once, so it cannot show which one mattered.
- **What it cannot show.** Hooks were off, with one model, one client, one small service and few runs.

The 504-character text that was tested is a starting point. Shipped text is generated from each
preset's tools and must pass its own rule (task 5.2).

## Owner decision: `verify_change` in the default tools

ADR-0039 keeps it out until daily use gives evidence, and these runs are not daily use.

1. **Keep ADR-0039 (recommended for now).** `plugin` and `full` have the tool. Claude Code and Codex
   get its findings at stop. Other clients on the default preset do not have the check.
2. **Run a new test with a rule written first,** on two models and both repository sizes, then write
   a new ADR. This needs the owner to accept a test in place of daily use.
3. **Add it now.** This is against ADR-0039 and the benchmark rule, so it is not recommended.
