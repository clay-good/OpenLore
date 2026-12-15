# openlore commands for get-shit-done (GSD)

Two Claude Code slash commands that add structural risk analysis and spec drift
verification to the [get-shit-done](https://github.com/gsd-build/get-shit-done) workflow.

Part of the [openlore agentic workflow pattern](../../docs/agentic-workflows/README.md).

## Commands

| Command | When | What it does |
|---|---|---|
| `/gsd:openlore-orient` | Before `/gsd:execute-phase` | orient + risk gate → writes `.planning/codebase/RISK-CONTEXT.md` |
| `/gsd:openlore-drift` | After `/gsd:verify-work` passes | drift check → appends spec status to `RISK-CONTEXT.md` |

## Installation

Copy the `commands/` directory into your project's `.claude/` folder:

```bash
cp -r examples/gsd/commands/.claude/commands/gsd/ .claude/commands/gsd/
```

Or copy into your global Claude Code commands:

```bash
cp -r examples/gsd/commands/gsd/ ~/.claude/commands/gsd/
```

## Prerequisites

1. openlore MCP server configured in `.claude/settings.json`
2. `openlore analyze $PROJECT_ROOT` run at least once

## Workflow

```mermaid
flowchart TD
    MAP["/gsd:map-codebase\nnarrative docs\n(STACK, ARCHITECTURE…)"] --> ORIENT

    subgraph SG_PRE ["openlore — pre-phase (brownfield)"]
        ORIENT["/gsd:openlore-orient\norient + analyze_impact"]
        ORIENT --> GATE{risk ≥ 70?}
        GATE -- yes --> INSERT["🔴 /gsd:insert-phase\nadd refactor phase"]
        GATE -- no --> RISK_CTX[".planning/codebase/\nRISK-CONTEXT.md"]
    end

    INSERT --> ORIENT
    RISK_CTX --> PLAN["/gsd:plan-phase N"]
    PLAN --> EXEC["/gsd:execute-phase N"]
    EXEC --> VERIFY["/gsd:verify-work N"]
    VERIFY --> TESTS{tests pass?}
    TESTS -- no --> GAP["/gsd:execute-phase --gaps-only"]
    GAP --> VERIFY
    TESTS -- yes --> DRIFT

    subgraph SG_POST ["openlore — post-phase"]
        DRIFT["/gsd:openlore-drift N\ncheck_spec_drift"]
        DRIFT --> RESULT{drift?}
        RESULT -- stale --> FIX["fix ref now"]
        RESULT -- gap --> NOTE["note → post-milestone\nopenlore generate"]
        RESULT -- none --> CLEAN["✅ clean"]
    end

    CLEAN --> COMPLETE["/gsd:complete-milestone"]
    NOTE --> COMPLETE
    FIX --> COMPLETE

    style INSERT fill:#fdd,stroke:#c00
    style TESTS fill:#fff3cd,stroke:#ffc107
    style CLEAN fill:#d4edda,stroke:#28a745
```

```
/gsd:new-project or /gsd:map-codebase   ← existing GSD commands

# openlore pre-flight (brownfield)
/gsd:openlore-orient [phase]            ← risk gate, writes RISK-CONTEXT.md

/gsd:plan-phase [N]                     ← existing GSD command
/gsd:execute-phase [N]                  ← existing GSD command
/gsd:verify-work [N]                    ← existing GSD command

# openlore post-flight (once verify-work passes)
/gsd:openlore-drift [N]                 ← drift check, appends to RISK-CONTEXT.md

/gsd:complete-milestone                 ← existing GSD command
```

## Risk gate

| Score | Level | Action |
|---|---|---|
| < 40 | 🟢 low | Proceed to execute-phase |
| 40–69 | 🟡 medium | Proceed — protect callers listed in RISK-CONTEXT.md |
| ≥ 70 | 🔴 high / critical | Stop — use `/gsd:insert-phase` to add a refactor phase first |

## Specs are optional

Both commands ask OpenLore what it found instead of listing folders. No spec framework and no
`openlore generate` run is needed.

| State | What happens |
|---|---|
| No spec source | `/gsd:openlore-orient` continues with structural analysis only; `/gsd:openlore-drift` says spec drift was not assessed and stops |
| ADR folders, Spec Kit, BMAD or plain requirement files | `/gsd:openlore-orient` lists the matching text from `search_specs` (`adrItems`, `specItems`); drift is not assessed, because these files have no code anchor |
| OpenSpec-format specs | Both commands use them: `search_specs` results and `check_spec_drift` |

The exact rules and limits are in [spec sources](../../docs/spec-sources.md).

## Relation to `/gsd:map-codebase`

`/gsd:map-codebase` uses parallel mapper agents to produce narrative documents
(STACK.md, ARCHITECTURE.md, etc.) — great for onboarding and big-picture understanding.

`/gsd:openlore-orient` is complementary: it produces **quantitative risk data** (fan-in,
fan-out, risk scores, call paths) from a pre-built static index. Both can coexist —
run `map-codebase` once for narrative context, `openlore-orient` before each phase for
risk-aware execution.
