# OpenLore for Claude Code

OpenLore gives Claude deterministic, local facts about your codebase: the call graph, the tests that
reach a function, the specs and decisions that govern it, and what an edit is likely to break. It
delivers them through hooks at the moments the agent can act, and through an MCP server for when the
agent wants to ask. There is no LLM in this path, and your code never leaves your machine.

## Install

```bash
claude plugin marketplace add clay-good/OpenLore
claude plugin install openlore@openlore
```

No config is needed. Requires Node.js 22.22 or later on your `PATH`.

**First use.** The plugin ships a small launcher, not the runtime. On the first hook it installs the
pinned `openlore` npm package once, in the background: about 15 s on macOS or Linux, about two
minutes on Windows, longer on a slow link. The first prompt says so; briefings start when it finishes. Then the first
prompt in each repository starts a background index build (seconds for a small repo, minutes for a
monorepo).

**Updates.** To get each release without asking, turn on auto-update for this marketplace: run
`/plugin`, open **Marketplaces**, select `openlore`, and choose **Enable auto-update**. Claude Code
does not auto-update third-party marketplaces unless you do this. A new version installs its new
runtime on first use and removes the old one.

**Build progress.** A plugin cannot set your status line, so build progress is not shown by
default. To see it (`OpenLore: indexing 45% (1,310/2,900 files)`), install the `openlore` CLI and
set `"statusLine": { "type": "command", "command": "openlore statusline" }` in
`~/.claude/settings.json`. The agent is never told about a build.

## What the agent gets

| Moment | Hook | What the agent sees |
|--------|------|---------------------|
| Session start | `SessionStart` | A short primer for the repository. After a compaction, a handoff briefing. |
| Prompt submitted | `UserPromptSubmit` | On the first prompt of a session, a repository summary of 12 lines or fewer (`CODEBASE.slim.md`; with an OpenLore runtime newer than 3.8.0). When the prompt names code exactly, the functions, callers, specs, and insertion points for it. |
| After an edit or a shell command | `PostToolUse`, `PostToolUseFailure` | Findings about the edit, and a record of test runs. |
| Before stop | `Stop` | One receipt: what the session changed, which tests reach it, and what drifted. |

The MCP server (`openlore`) exposes 15 read-only tools, such as `orient`, `search_code`,
`blast_radius`, `recall`, and `verify_claim`.

Every hook fails open: if OpenLore cannot answer, the agent continues without it.

Six skills ship with the plugin, each 80 lines or fewer and naming only tools the plugin exposes:
`openlore-orient`, `openlore-debug`, `openlore-review-changes`, `openlore-write-tests`, and
`openlore-implement-story`. The five code workflows each end with one action per finding: fix it, record a decision with
the proof, or raise it to a human when the evidence warrants it.

## Optional local semantic search

Run `/openlore:openlore-embeddings` to enable or disable local embeddings, even without the CLI.
The skill explains the download and asks for confirmation. With the CLI, use
`openlore embed --local --global` or `openlore embed --off --global`.
Both save the choice in `~/.openlore/config.json` (`OPENLORE_GLOBAL_CONFIG` can override this path).

Only a user-wide `embedding.provider: "local"` authorizes the extra package download. A project's
`embedding: null` or a different provider disables local runtime selection for that project;
a repository alone cannot trigger installation. Project settings still take precedence.

On the next invocation, the launcher installs a separate local runtime in the background at the
plugin lockfile's package versions. An existing lean runtime keeps serving keyword search. After
`install.log` reports completion, reconnect the MCP server or restart Claude Code to use it.
Existing indexes built with `openlore embed --local` can then be queried semantically. To build or
replace an index through the plugin, run `node "${CLAUDE_PLUGIN_ROOT}/runtime/openlore.mjs" analyze --force`.
Disabling the default also takes effect after reconnecting; cached packages and models remain.

## What it runs, writes, and sends

**Runs:** `node` with `runtime/openlore.mjs` from this plugin for each hook and for the MCP server.
On first use of a version it runs `npm install` once, in a detached process. A first run or a stale
index in a repository starts one detached `node` process that rebuilds the index and then exits.

**Fetches:** on first use of each plugin version, `npm install` downloads the pinned `openlore`
package and its dependencies from the npm registry (your npm configuration applies). With user-wide
local embeddings enabled, it also downloads Transformers.js and its CPU dependencies (hundreds of MB,
potentially about 1 GB depending on the platform). The local embedder downloads its model from
Hugging Face on first use (about 90 MB for the default model).

**Writes:**

- In Claude Code's data folder for this plugin (`${CLAUDE_PLUGIN_DATA}`, removed on uninstall):
  `runtime/<version>/` (the npm packages, about 820 MB), an optional `runtime/<version>-local/`, and `install.log`.
- User-wide opt-in writes `~/.openlore/config.json`; downloaded models are cached in `~/.openlore/models/`.
- In each repository you use it in:
  - `.openlore/`: the index, analysis files, session records, and `config.json`;
  - `.gitignore`: one `.openlore/` line, added when it is missing;
  - `openspec/specs/`: an empty folder, created on first run. Git does not track empty folders.

**Sends:** nothing. No telemetry, and no code or index data leaves your machine.

- The npm update notifier does not run: it only prints in an interactive terminal.
- Semantic embeddings are off by default. Their packages are installed only after user-wide opt-in.
- Spec generation, chat, and the graph viewer call an LLM provider. They are separate `openlore`
  CLI commands that you start yourself; this plugin never starts them.

## Use with the `openlore` CLI

If you ran `openlore install`, its hooks stay in your Claude settings. The plugin sees them and keeps
its own hooks silent, so nothing runs twice. The CLI's MCP entry and the plugin's server both start;
run `openlore install --uninstall` to keep only the plugin. The CLI stays useful for the status line, git
hooks, and the `openlore` commands.

## Links

- Source and full docs: <https://github.com/clay-good/openlore>
- Security policy: <https://github.com/clay-good/openlore/blob/main/SECURITY.md>
- License: MIT
