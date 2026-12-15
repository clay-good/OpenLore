# BMAD assets for openlore

BMAD Method implementation of the [openlore agentic workflow pattern](../../docs/agentic-workflows/README.md).

See [docs/agentic-workflows/BMAD.md](../../docs/agentic-workflows/BMAD.md) for the full integration guide.

## Specs are optional

OpenLore reads BMAD planning files as they are: with `_bmad/` and `_bmad-output/` in the
repository, `orient` and `search_specs` return the matching PRD requirements, architecture
decisions and story criteria in `specItems`, each with file and line. No OpenSpec folder and no
`openlore generate` run is needed. The exact rules and limits are in
[spec sources](../../docs/spec-sources.md).

`check_spec_drift` is different: it needs the code anchors that only OpenSpec-format specs have.

| State | What happens |
|---|---|
| BMAD files only | `search_specs` serves them in `specItems`; `check_spec_drift` says `not assessed: source has no code anchors (found: bmad; …)` and assesses nothing |
| OpenSpec-format specs exist | `search_specs` results and `check_spec_drift` work on them |
| You want drift checks | Write OpenSpec-format specs: by hand, with the `openlore-generate` skill, or with `openlore generate` (needs an LLM provider). `tasks/onboarding.md` shows this optional step |

The `implement-story.md` task reads these states from the tool answers.

## Workflow

```mermaid
flowchart TD
    ONBOARD["openlore analyze\n(generate is optional)"]

    subgraph ARCH ["🏛️ Architecture"]
        ONBOARD --> OVERVIEW["get_architecture_overview\nget_refactor_report"]
        OVERVIEW --> PROPOSAL["generate_change_proposal × epic\nannotate_story × story\n→ risk_context pre-filled"]
    end

    subgraph PLAN ["📋 Sprint Planning"]
        PROPOSAL --> SPRINT["sprint-planning.md\nconflict detection\nrefactor ordering"]
        SPRINT --> GATE{risk ≥ 70?}
        GATE -- yes --> REFACTOR["refactor.md\n🔴 refactor first"]
        GATE -- no --> LOCKED["Sprint locked"]
        REFACTOR --> SPRINT
    end

    subgraph IMPL ["⚙️ Per Story"]
        LOCKED --> ORIENT["orient + analyze_impact\n(confirm risk_context)"]
        ORIENT --> CODE["implement"]
        CODE --> TESTS["tests green ✅"]
        TESTS --> DRIFT["check_spec_drift"]
        DRIFT --> DONE["story done ✅"]
    end

    style ONBOARD fill:#f0f0f0,stroke:#999
    style REFACTOR fill:#fdd,stroke:#c00
```

## Setup (BMAD via npm)

### Prerequisites

- Node.js 20+
- BMAD installed in your project: `npx bmad-method install`
- openlore MCP server running and indexed (`openlore analyze && openlore generate`)

### Step 1 — Copy assets into your BMAD project

```bash
# From your project root (where _bmad/ lives)
cp /path/to/openlore/examples/bmad/agents/architect.md \
   _bmad/_memory/architect-sidecar/openlore.md

cp /path/to/openlore/examples/bmad/tasks/*.md \
   _bmad/openlore/tasks/

cp /path/to/openlore/examples/bmad/templates/*.md \
   _bmad/openlore/templates/
```

### Step 2 — Install the architect customization

```bash
cp /path/to/openlore/examples/bmad/setup/architect.customize.yaml \
   _bmad/_config/customizations/architect.customize.yaml
```

This tells the BMAD Architect agent to load the openlore structural analysis
instructions every time it starts, via the sidecar mechanism.

### Step 3 — Recompile BMAD agents

```bash
npx bmad-method install
```

BMAD recompiles the Architect agent with the new customization. The compiled
markdown agent file now includes a `Load COMPLETE file` directive pointing to
`_bmad/_memory/architect-sidecar/openlore.md`.

### Step 4 — Start an architecture session

Open your IDE and start a conversation with the BMAD Architect agent.
The agent will automatically load the openlore instructions and begin
with Phase 0 (Structural Reality) before any design work.

---

## Contents

| Path | Purpose | Where it goes in BMAD |
|---|---|---|
| `agents/architect.md` | Architect sidecar — structural analysis before architecture | `_bmad/_memory/architect-sidecar/openlore.md` |
| `agents/dev-brownfield.md` | Dev agent fallback gate when planning was skipped | `_bmad/_memory/dev-sidecar/openlore-fallback.md` *(optional)* |
| `tasks/onboarding.md` | One-time baseline: analyze + generate specs | `_bmad/openlore/tasks/` |
| `tasks/sprint-planning.md` | Sprint validation: conflict detection, refactor ordering | `_bmad/openlore/tasks/` |
| `tasks/implement-story.md` | Implementation: risk-proportional orient → code → tests → drift | `_bmad/openlore/tasks/` |
| `tasks/refactor.md` | Safe refactor task for risk ≥ 70 stories | `_bmad/openlore/tasks/` |
| `templates/story.md` | Story template with `risk_context` section | `_bmad/openlore/templates/` |
| `setup/architect.customize.yaml` | BMAD customization — enables sidecar load | `_bmad/_config/customizations/` |
