# One core for every client: MCP and shell for asking, thin hooks for telling

> Priority: P1 · Partly built: the shared core (tasks 2.1, 2.2), generated server instructions (3.1 to 3.3), Codex patch reading (4.1), hook state in `doctor` (4.2) and the generated support table (5.1). Open: 1.1, 1.2, 4.3, 5.2
> Reaches the agent through: MCP server instructions, every MCP tool, and the Claude Code and Codex hooks
> Why it helps the agent: any MCP client can ask. Claude Code and Codex are also told when a fact matters.

## Problem

MCP lets a model call a tool. The MCP pages read on 2026-11-30 (revision 2026-07-28) define no event
before an edit, after an edit or at the end of a turn. Server `instructions` are optional guidance,
and those pages do not say a client must use them. So MCP is the shared base, but it cannot deliver
a fact the agent did not ask for.

| Measured (Claude Code, Sonnet 5.5) | Result |
|---|---|
| Default tools, agent chooses | 0 of 36 earlier runs, and 0 of 15 new runs, used OpenLore |
| Facts delivered by the stop hook | 8 of 8 contract runs repeated the fact: 4 true, 4 false |
| `verify_change` available, plus instructions that say when to call it | Called in 6 of 6 reviews of uncommitted changes |
| Instructions without early loading, on caller questions | 0 of 12 runs used OpenLore. The OpenLore setups scored 12 of 12 and plain Claude 11 of 12 |

The new instructions failed the rule set before the run (`design.md`), so this change does not ship
them as tested. Today's code also has gaps:

- The server instructions (`BREADTH_POINTER`, `mcp.ts`) describe presets and never say when to call
  a tool. They are sent only on `substrate` (`leanDefaultActive`).
- The action and proof of each finding are chosen in the hook (`VERIFY_CHANGE_ACTION` and
  `RAISE_CODES`, `hook.ts:631-638`; proof at `:700-733`), not in the shared check.
- In a Codex replay built from its documentation, a bad import was reported after the edit but not
  before it: `pendingEdit` (`hook.ts`) reads Claude Code's edit fields, not an `apply_patch`.
- The hook run record has no harness field (`recordHookRun`), so `doctor` cannot tell a Codex run
  from a Claude Code run. `README.md:103` already says Codex gets the edit, stop and compaction
  moments, with no recorded live run.

## What changes

- **One core.** A check decides its own findings, actions and proof. An adapter may only translate events, remove repeats, fit the budget and choose what to hand back. The pending-edit checks and the action table move out of `hook.ts`.
- **Instructions stay accurate.** They name only tools the server exposes. A change that adds routing text ships only after it passes a rule written before its test.
- **Codex before-edit parity.** Read an `apply_patch` into the exact content Codex would write. If any file in the patch cannot be applied exactly, the whole patch gets no pending-edit finding.
- **Proven support.** Each client and moment is `live` (a saved real run shows delivery), `replayed` (documented payloads only) or `not supported`, in one generated table in `docs/install.md`. Only `live` is called supported. The README is changed to match.
- **Visible hook state.** The run record gains the harness, and every exit path records a run. `openlore doctor` reports each hook as installed, seen to run, or not seen. For Codex it says when a hook needs review or re-review after an upgrade. It never trusts a hook for the user.

## What does not change

- The default tools do not change: ADR-0039 keeps `verify_change` out of `substrate`. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- No early tool loading (`design.md`). There is no shell command for `verify_change`; the roadmap cut it. On the default preset, a client without hooks has no path to that check. The owner decides whether that should change.

## Limits we disclose

- No real Codex session has run. Codex has no documented file-read hook, so first-touch briefings stay Claude Code only.
- Some client facts come from page summaries. Task 1.1 checks each one on an installed version before code depends on it.
- Instructions can help an agent choose, but cannot make it choose.

## Depends on

`fix-unproven-absence-verdicts` first: more use of a wrong answer does more harm. `make-stop-quiet-and-fast` sets what a stop hook hands back. Task 5.2 needs the agent harness from `gate-releases-on-agent-outcomes` group 2.
