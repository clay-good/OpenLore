---
name: openlore-embeddings
description: Enable or disable user-wide local semantic embeddings for the OpenLore plugin. Use when the user asks for local embeddings or semantic search.
---

# OpenLore local embeddings

Explain the choice before enabling it: the plugin normally uses keyword search. Local embeddings
add Transformers.js and its CPU runtime (hundreds of MB, potentially about 1 GB depending on the
platform), plus a one-time model download of about 23 MB from Hugging Face on first use. Code and
index data stay on the machine. The choice applies to all projects; project settings take precedence.

Ask for confirmation before enabling unless the user has already explicitly approved that download.
After confirmation, run:

```sh
node "${CLAUDE_PLUGIN_ROOT}/runtime/openlore.mjs" embed --local --global
```

The next plugin invocation prepares a separate runtime in the background, using versions from the
plugin lockfile. Existing keyword tools keep working. Check `${CLAUDE_PLUGIN_DATA}/install.log`
for completion, then reconnect the OpenLore MCP server (or restart Claude Code). Existing local
indexes can then be queried semantically. To create or replace an index, run:

```sh
node "${CLAUDE_PLUGIN_ROOT}/runtime/openlore.mjs" analyze --force
```

To turn off the user-wide default, run:

```sh
node "${CLAUDE_PLUGIN_ROOT}/runtime/openlore.mjs" embed --off --global
```

Reconnect the MCP server to apply the change. This preserves cached packages/models and does not
override a project's own embedding preference. A project can disable inherited embeddings with
`"embedding": null` in `.openlore/config.json`.
