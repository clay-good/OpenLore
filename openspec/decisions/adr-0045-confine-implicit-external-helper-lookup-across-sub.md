# ADR-0045: Confine implicit external helper lookup across subprocess wrappers

## Status

accepted (auto-accepted, unreviewed)

**Domains**: mcp-security, llm, cli

## Context

The shared subprocess wrappers harden Git but leave bare diagnostic and integration helpers such as df, gh, and openspec subject to repository PATH shadowing. Browser and update launchers need the same boundary.

## Decision

Confine implicit external helper lookup across subprocess wrappers

## Consequences

Resolve bare helper names outside the analyzed repository and filter child PATH; preserve explicitly selected executable paths, Git-specific flags, and normal external installations.

> Recorded by openlore decisions on 2027-01-01
> Decision ID: 2040ad69
