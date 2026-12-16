# Frozen configuration compatibility fixtures

These files are immutable evidence of configuration shapes accepted by published OpenLore releases.
They intentionally do not move with the current schema.

- `2.0.0-default.json` captures the configuration factory shape from tag `v2.0.0`.
- `2.1.9-customized.json` captures the customized pre-2.2 shape reported in issue #386, including a
  missing `generation.domains` field that was accepted before strict validation.
- `2.2.0-default.json` captures the configuration factory shape from tag `v2.2.0`.
- `3.0.0-default.json` captures the configuration factory shape for the v3 release candidate.
- `3.0.1-default.json` captures the unchanged configuration factory shape for the v3.0.1
  release-pipeline patch.
- `3.1.0-default.json` captures the default configuration factory shape for v3.1.0 and schema 1.2.0.
- `3.1.0-workspace.json` captures the optional workspace-shard and retrieval settings introduced in
  v3.1.0.
- `3.1.1-default.json` captures the unchanged default configuration factory shape for v3.1.1 and
  schema 1.2.0.
- `3.2.0-default.json` captures the unchanged default configuration factory shape for v3.2.0 and
  schema 1.2.0.
- `3.3.0-default.json` captures the unchanged default configuration factory shape for v3.3.0 and
  schema 1.2.0. `3.3.0-pi-all.json` captures the explicit Pi all-tools option.
- `3.3.1-default.json` captures the unchanged default configuration factory shape for v3.3.1 and
  schema 1.2.0.
- `3.4.0-default.json` captures the unchanged default configuration factory shape for v3.4.0 and
  schema 1.2.0. `3.4.0-embedding-null.json` captures `embedding: null`, which v3.4.0 accepts to turn
  off an embedding inherited from the user-wide `~/.openlore/config.json` defaults.
- `3.5.0-default.json` captures the unchanged default configuration factory shape for v3.5.0 and
  schema 1.2.0 (the release added MCP tools and index self-healing, not config behavior).
- `3.6.0-default.json` captures the unchanged default configuration factory shape for v3.6.0 and
  schema 1.2.0 (the release added the contract graph, agent-loop receipts, and IaC binding, not
  config behavior).
- `3.7.0-default.json` captures the default configuration factory shape for v3.7.0 and schema
  1.2.0: `openspecPath` is no longer written when no spec corpus exists. `3.7.0-customized.json`
  captures the keys v3.7.0 adds: `adrPaths`, per-lane `filePolicies`, and
  `configurationAssistant.reviewMode`, with `openspecPath` set to `docs`.
- `3.8.0-default.json` captures the unchanged default configuration factory shape for v3.8.0 and
  schema 1.2.0 (the release added test-evidence claims and spec-path fixes, not config behavior).
- `3.9.0-default.json` captures the unchanged default configuration factory shape for v3.9.0 and
  schema 1.2.0. `3.9.0-customized.json` captures the `hooks.after-read` key v3.9.0 adds, set to
  `false` to turn off the first-read briefing.
- `3.10.0-default.json` captures the unchanged default configuration factory shape for v3.10.0 and
  schema 1.2.0 (the release is accuracy and security fixes, not config behavior).
- `3.10.1-default.json` captures the unchanged default configuration factory shape for v3.10.1 and
  schema 1.2.0 (a security and accuracy patch, not config behavior).
- `3.11.0-default.json` captures the unchanged default configuration factory shape for v3.11.0 and
  schema 1.2.0 (the release is security fixes and change evidence, not config behavior).

For each release, add at least one `<package-version>-*.json` fixture before changing the package
version. Include both a factory-default shape and a realistic customized shape when the release
changes configuration behavior. Never regenerate or edit an older fixture; add an explicit migration
when a frozen fixture stops loading.
