---
name: openlore-embeddings
description: Enable or disable local semantic search for OpenLore. Use when the user asks for local embeddings or semantic search.
---

# Configure semantic search

OpenLore uses keyword search by default, with no model download or API key. Explain that optional
local embeddings download a small model and use CPU time, then follow the user's choice.

1. To enable local embeddings, run `openlore embed --local` in the project.
2. To return to keyword search, run `openlore embed --off`.
3. Check `openlore doctor` for the active search mode and any missing dependency.

If the optional `@huggingface/transformers` dependency is missing, install it in the same environment
as OpenLore, then retry the requested command. All agents use the same configuration and index;
there is no separate plugin runtime or agent-specific download.
