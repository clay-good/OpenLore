# Repository security review

Reviewed for v3.11.2 on 2026-12-22. Scope: repository-controlled data reaching module
loaders, subprocesses, and daemon discovery. This is a focused source review with
regression tests, not a guarantee that all vulnerabilities have been found.

| Finding | Change | Evidence |
| --- | --- | --- |
| GHSA-f8qr-hvhc-wv25: version lookup loaded a repository path with `require()` | Parse the exact manifest as confined regular-file JSON, capped at 1 MiB | All four reported layouts failed before the fix; helper and caller regressions pass. Built MCP and CLI generation leave the external marker absent. |
| Git clean/process filters execute during read-only operations | Discover configured driver names and disable clean, smudge, process, and required settings in all four Git wrappers | Harmless marker reproduction through `git diff`; regression cases cover all wrappers, required process filters, checkout smudge filters, and `-C`. |
| Bare helper lookup can select a repository executable | Resolve Git and Gryph from external absolute PATH entries; consolidation uses only an installation-relative CLI | A repository-first Git PATH regression failed before the change. Windows also searches cwd before PATH ([Node 22 source](https://github.com/nodejs/node/blob/v22.22.0/deps/uv/src/win/process.c#L359)); tests cover planted binaries, symlinks, and consolidator launch authority. |
| Daemon descriptors were read without a size or file-type bound | Use the existing nonblocking bounded reader, capped at 64 KiB | Oversized and symlink descriptors were accepted before the change; both descriptor read APIs now refuse them. |

Additional paths traced:

- Native grammar and embedding imports resolve from OpenLore's installation. Grammar names
  at production call sites are fixed; configured local models pass the existing trust check.
- Extraction and embedding workers use installation-relative entries.
- Background consolidation and hook launchers resolve OpenLore's own CLI. LLM CLI providers
  use isolated temporary working directories.
- Git's existing hook, external-diff, textconv, signature-display, and lazy-fetch guards remain.
- Daemon host, port, protocol, and health checks share the existing loopback validator.
  Remote provider endpoints and TLS settings pass the existing repository trust checks.

Filter discovery adds a bounded config subprocess to filter-capable Git operations and is
not cached. Filter transformations are intentionally disabled, so LFS or custom-filter
repositories may show raw-content differences. This does not sandbox Git or installed
dependencies, or provide an atomic snapshot against a process concurrently rewriting Git
configuration. Operator-selected executables and installed dependencies remain trusted.
