# ADR-0042: Provenance is one request-scoped batched git read, invalidated by a process-wide write epoch

## Status

accepted

**Domains**: 

## Context

Asking git per path cost up to three processes each (611 for one orient, about 6 s of mostly process start-up), so the check that labels served bytes reviewed-corpus or local-unreviewed is now two batched reads per request. Cross-domain because it binds three places at once: the mcp-handlers readers that ask the question, the mcp-security invariant that no unreviewed content may carry the reviewed corpus's authority, and the write funnels in utils and decisions that must announce a write. Three choices govern future code. (1) Request scope via AsyncLocalStorage, not a time-windowed cache: any window wide enough for a slow handler is wide enough to serve a label from a state the repository no longer has. (2) Request scope alone is not sound, because a write is a fact about the repository and not about the request that made it; a process-wide write epoch, checked on every reuse, is what stops one request answering from a read another request wrote across. (3) A path shape or spelling must never be able to produce reviewed-corpus for edited content, so an absolute path (judged in the running platform's own terms) and pathspec magic are refused, while every unicode normalization of a name is matched.

## Decision

Provenance is one request-scoped batched git read, invalidated by a process-wide write epoch

## Consequences

A new provenance call site is correct by default if it runs inside a request scope; a new moment that reaches a provenance reader must open one. A new repository-content write must pass an atomic-write funnel or call noteRepoContentWritten itself, or a request can report its own fresh bytes as reviewed. Labels stay verified against a verbatim per-path oracle in served-content.test.ts, so a future narrowing has to be declared there.

> Recorded by openlore decisions on 2026-12-06
> Decision ID: 690b07e7


