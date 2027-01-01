# ADR-0044: Carry the analyzed project root into local CLI provider execution

## Status

accepted (auto-accepted, unreviewed)

**Domains**: llm, mcp-security, api, verifier, drift

## Context

Embedded APIs and directory-targeted commands may analyze a repository outside process.cwd; executable and PATH confinement must use that repository rather than the host working directory.

## Decision

Carry the analyzed project root into local CLI provider execution

## Consequences

Add an optional projectRoot to LLM service options and CLI provider constructors; existing callers retain the cwd default, while repository entry points pass their validated root.

> Recorded by openlore decisions on 2027-01-01
> Decision ID: e8a8b597
