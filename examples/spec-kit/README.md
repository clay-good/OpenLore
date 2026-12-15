# openlore extension for spec-kit

Adds structural risk analysis, and spec drift verification for projects that also keep OpenSpec-format specs, to the
[spec-kit](https://github.com/github/spec-kit) Spec-Driven Development workflow.

Part of the [openlore agentic workflow pattern](../../docs/agentic-workflows/README.md).

## What it does

| Hook | Command | When |
|---|---|---|
| `before_implement` | `speckit.openlore.orient` | Before `/speckit.implement` — orient + risk gate |
| `after_implement` | `speckit.openlore.drift` | After implementation + green tests — drift check |

## When to use it

**Brownfield** (existing codebase): always useful. `orient` surfaces high-risk functions
before you touch them, with the matching lines of your Spec Kit specs; `drift` checks
OpenSpec-format specs when the project has them.

**Greenfield** (new project, no existing code): skip `orient` (nothing to analyse yet).

## Installation

```bash
# In your project directory
specify extension add openlore
```

Or manually copy this directory into `.specify/extensions/openlore/`.

## Prerequisites

1. openlore MCP server running and configured in your AI agent
2. `openlore analyze $PROJECT_ROOT` run at least once

## Workflow

```mermaid
flowchart TD
    A["/speckit.specify\nspec from requirements"] --> B["/speckit.plan\ntechnical plan"]
    B --> C["/speckit.tasks\ntask breakdown"]
    C --> ORIENT

    subgraph SG_PRE ["openlore — pre-flight (brownfield)"]
        ORIENT["speckit.openlore.orient\norient + analyze_impact"]
        ORIENT --> GATE{risk ≥ 70?}
        GATE -- yes --> BLOCKED["🔴 blocked\nadd refactor task"]
        GATE -- no --> RISK_CTX["Risk Context\npasted into tasks.md"]
    end

    RISK_CTX --> D["/speckit.implement\nexecute tasks"]
    BLOCKED --> C

    D --> TESTS["tests green ✅"]
    TESTS --> DRIFT

    subgraph SG_POST ["openlore — post-flight"]
        DRIFT["speckit.openlore.drift\ncheck_spec_drift"]
        DRIFT --> E{drift?}
        E -- stale --> FIX["fix spec reference now"]
        E -- gap/uncovered --> NOTE["note for post-sprint\nspec update"]
        E -- none --> CLEAN["✅ clean"]
    end

    style BLOCKED fill:#fdd,stroke:#c00
    style TESTS fill:#d4edda,stroke:#28a745
```

```
/speckit.specify       → spec from requirements
/speckit.plan          → technical plan from spec
/speckit.tasks         → task breakdown from plan

# openlore pre-flight (brownfield only)
/speckit.openlore.orient   → orient + risk gate → paste Risk Context into tasks.md

/speckit.implement     → execute tasks

# openlore post-flight (once tests are green)
/speckit.openlore.drift    → drift check → note any spec updates needed
```

## What OpenLore reads in a Spec Kit project

OpenLore reads your Spec Kit files as they are; it needs no OpenSpec folder and no
`openlore generate` run. The commands ask OpenLore what it found instead of listing folders.

| Command | Reads | With Spec Kit files only |
|---|---|---|
| `speckit.openlore.orient` | `orient`, `search_specs` | `specItems` holds the matching `FR-NNN` lines, acceptance scenarios and `tasks.md` items of `specs/<feature>/`, each with file and line |
| `speckit.openlore.drift` | `check_spec_drift` | Not assessed: drift needs the code anchors that only OpenSpec-format specs have. The command says so and stops |

`plan.md` is not read. The exact rules and limits are in
[spec sources](../../docs/spec-sources.md).

## Risk gate

| Score | Level | Action |
|---|---|---|
| < 40 | 🟢 low | Proceed |
| 40–69 | 🟡 medium | Proceed — protect listed callers |
| ≥ 70 | 🔴 high / critical | Stop — refactor first |
