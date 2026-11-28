# ADR-0040: Settle repeat reads in a fast entry beside the CLI

## Status

accepted (auto-accepted, unreviewed)

**Domains**: cli

## Context

The after-read hook fires on every Read; the CLI cold start is about 0.3 s, so a repeat read of a briefed file must not pay it. dist/cli/hook-read.js does not load the CLI or the graph (it reads the session record and the config), settles a repeat read (marks use, records the run) and hands a first touch to the CLI with the stdin it read. A second entry name is accepted by isOpenloreCliEntryPath so the guard, doctor and uninstall treat it as OpenLore's own.

## Decision

Settle repeat reads in a fast entry beside the CLI

## Consequences

`openlore install` wires the `after-read` hook to `dist/cli/hook-read.js`, not `dist/cli/index.js`.
A repeat read costs one Node start (about 120 ms measured), a first touch the CLI start too. Without a
built entry (an `npx` install) the read hook is not wired at all.

> Recorded by openlore decisions on 2026-11-28
> Decision ID: 44f89618


