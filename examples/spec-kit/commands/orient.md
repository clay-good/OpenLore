---
description: "Pre-flight structural risk check — orient + analyze_impact before implementation. Gates on riskScore ≥ 70."
tools:
  - 'openlore/orient'
  - 'openlore/analyze_impact'
  - 'openlore/search_specs'
---

# openlore: Pre-flight Check

Run this command **before** `/speckit.implement` on an existing codebase.
It identifies the functions affected by the planned tasks, scores their blast radius,
and surfaces the written requirements that apply — so you don't discover high-risk
areas mid-implementation.

> **Greenfield projects** (no existing codebase): skip this command.
> It is only useful when implementing against an existing codebase.

## Prerequisites

1. openlore MCP server configured in your AI agent settings
2. `openlore analyze` run at least once on the project directory
   (produces the `.openlore/` cache used by orient)

## User Input

$ARGUMENTS

If a project directory is provided, use it. Otherwise use the current working directory.

## Step 1 — Read tasks.md

Read `specs/{feature}/tasks.md` to extract the list of planned tasks.
Summarise the implementation intent in one sentence — this is the `$TASK_DESCRIPTION`
passed to orient.

If tasks.md does not exist, ask the user for a brief description of what they are about
to implement.

## Step 2 — Orient

```
openlore orient
  directory: $PROJECT_ROOT
  task: $TASK_DESCRIPTION
  limit: 7
```

If orient returns `"error": "no cache"`:
> "openlore has no analysis cache for this project. Run `openlore analyze $PROJECT_ROOT`
> first (takes ~1 min), then re-run `/speckit.openlore.orient`."
> Stop here.

## Step 3 — See which spec sources OpenLore found

Do not list folders. Read the orient result from Step 2:

| In the orient result | Meaning |
|---|---|
| `specSources.found` includes `spec-kit` | OpenLore read `specs/<feature>/spec.md` and `tasks.md`. `specItems` holds the `FR-NNN` lines, acceptance scenarios and tasks that share a word with the task, each with file and line. |
| `specDomains` is not empty | The project also has OpenSpec-format specs. |
| `specSources.found` is empty | No spec source was found. Continue with structural analysis only (orient + impact). This is a normal state. |

## Step 4 — Check existing requirements

```
openlore search_specs
  directory: $PROJECT_ROOT
  query: $TASK_DESCRIPTION
  limit: 5
```

Read `specItems` (Spec Kit, BMAD and plain requirement files), `adrItems` (ADR folders) and
`results` (OpenSpec-format specs). List the requirements that apply and note any constraint on the
planned implementation. These items are matched by the words of the query; an item is written
intent with a file and line, not a statement that the code does it.

If nothing matches, note it — the planned change may be in an area with no written requirement.

## Step 5 — Impact analysis

For each of the top 2 functions returned by orient:

```
openlore analyze_impact
  directory: $PROJECT_ROOT
  symbol: $FUNCTION_NAME
  depth: 2
```

Build a risk summary table:

| Function | File | Risk Score | Level | Callers |
|----------|------|-----------|-------|---------|

## Step 6 — Decision gate

| Max risk score | Action |
|---|---|
| < 40 | 🟢 Proceed — risk is low. Show insertion points from orient. |
| 40–69 | 🟡 Proceed with caution — protect the callers listed above. |
| ≥ 70 | 🔴 **Stop.** Do not implement until the high-risk function is refactored. |

**If any function has riskScore ≥ 70:**

> "⚠️ High structural risk detected on `$FUNCTION_NAME` (score: $SCORE).
> Implementing against this function risks breaking $CALLER_COUNT callers.
>
> Recommended: add a refactor task to tasks.md for `$FUNCTION_NAME` and schedule
> it before the tasks that touch it. Then re-run `/speckit.openlore.orient`."
>
> Stop and wait for user confirmation before proceeding.

## Step 7 — Summary

Output a compact block to paste into tasks.md or plan.md as a `## Risk Context` note:

```
## Risk Context (openlore)
- Domains: {domains}
- Max risk: {score} {badge}
- Functions in scope: {fn1} ({file1}), {fn2} ({file2})
- Callers to protect: {callers}
- Blocking refactors: {none | list}
- Insertion point: {top insertion point}
```

Ask the user: "Paste this into your tasks.md? (yes/no)"
If yes, append it before the first task phase.
