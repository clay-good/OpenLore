---
description: "Post-implementation spec drift check — verify the implementation matches existing OpenSpec-format specifications, when the project has them."
tools:
  - 'openlore/check_spec_drift'
---

# openlore: Drift Check

Run this command **after** `/speckit.implement` and **only once tests are green**.

It compares the implementation against OpenSpec-format specifications and reports
gaps, stale references, and uncovered files.

> **Spec Kit files only?** Drift needs a code anchor under each requirement
> (`- **Implementation**: ...`), and only OpenSpec-format specs have one. With no OpenSpec corpus,
> `check_spec_drift` answers `not assessed: source has no code anchors (found: spec-kit; …)` and
> assesses nothing. That is a normal state,
> not a failure: your `specs/<feature>/spec.md` files are still read by `orient` and
> `search_specs` (see `/speckit.openlore.orient`).

## Prerequisites

1. openlore MCP server configured in your AI agent settings
2. Tests passing — do not run drift check on a red test suite
3. `openlore analyze` run at least once (same requirement as orient)

## User Input

$ARGUMENTS

If a project directory is provided, use it. Otherwise use the current working directory.

## Step 1 — Confirm tests are green

Ask the user: "Are all tests passing?"

If the answer is no: "Run tests first and fix any failures. Drift check is only
meaningful on a green test suite." Stop here.

## Step 2 — Run drift check

Do not list folders; the tool says what it found.

```
openlore check_spec_drift
  directory: $PROJECT_ROOT
```

## Step 3 — No OpenSpec corpus

If the answer has `reason: "no-spec-source"` or `reason: "source-has-no-code-anchors"`:
> "Spec drift was not assessed: this project has no OpenSpec-format specs. Nothing is wrong.
> Spec Kit requirements are served by `orient` and `search_specs`."

Stop here. Do not report zero drift, and do not ask the user to generate specs.

## Step 4 — Interpret results

| Drift type | Meaning | Action |
|---|---|---|
| `uncovered` on new files | New code not yet in any spec | Note for post-sprint spec update |
| `gap` on existing domain | Existing spec missing coverage of new behaviour | Update the spec for `$DOMAIN` |
| `stale` | Spec references a function that no longer exists | Fix the reference in the spec file |
| No drift | ✅ Implementation matches specs | Done |

## Step 5 — Output

Report findings in a compact table. For each gap or uncovered item:
- Which file / domain is affected
- Recommended action (update the spec, or fix the reference)

If drift is found on domains touched by this implementation:
> "Spec drift detected. These spec updates can be made now or batched post-sprint.
> Recommend: note them in `specs/{feature}/plan.md` under a `## Spec Updates` section
> rather than interrupting the current sprint."

If no drift:
> "✅ No spec drift. Implementation is consistent with the OpenSpec-format specifications."
