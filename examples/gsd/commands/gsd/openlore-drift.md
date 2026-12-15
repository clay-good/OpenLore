---
name: gsd:openlore-drift
description: Post-phase spec drift check via openlore MCP — verify implementation matches OpenSpec specifications. Run after verify-work and green tests.
argument-hint: "[phase number]"
allowed-tools:
  - mcp__openlore__check_spec_drift
  - mcp__openlore__get_spec
  - Read
  - Write
---

<objective>
Verify that the completed phase implementation is consistent with existing OpenSpec specifications.
Report gaps, stale references, and uncovered files.

Run this after `/gsd:verify-work` confirms the phase is working, not before.
</objective>

<when_to_use>
Run this command:
- After `/gsd:verify-work` passes (or gaps are resolved)
- Before `/gsd:complete-milestone` as a final quality check
- Any time you want to confirm implementation stays aligned with specs

Skip this command:
- Before verify-work passes (drift check on broken code is not useful)

**If no specs exist yet**: do not skip — use this command to trigger `openlore generate`
and create the baseline. See Step 1.
</when_to_use>

<prerequisites>
1. openlore MCP server configured in Claude Code settings
2. Tests passing — confirm with user before proceeding
3. `openlore analyze` cache exists
</prerequisites>

<process>

<step name="confirm_tests">
Ask the user: "Are tests passing for this phase?"

If no: "Fix test failures first. Drift check on a red test suite is not actionable."
Stop here.
</step>

<step name="run_drift">
Do not list folders; the tool says what it found.

```
openlore check_spec_drift
  directory: $PROJECT_ROOT
```

If the answer has `reason: "no-spec-source"` or `reason: "source-has-no-code-anchors"`: spec drift needs OpenSpec-format specs, and this
project has none. Say "Spec drift not assessed: no OpenSpec-format specs. Nothing is wrong." and
stop. Do not report zero drift, and do not ask the user to generate specs.
</step>

<step name="interpret">
Classify each finding:

| Type | Meaning | Recommended action |
|---|---|---|
| `uncovered` on new files | New code not yet in any spec | Batch for post-milestone spec update |
| `gap` on existing domain | Spec missing new behaviour | Update the spec for `$DOMAIN` now or post-milestone |
| `stale` | Spec references deleted/renamed function | Fix reference in spec file |
| No drift | ✅ Clean | Done |
</step>

<step name="output">
If drift found:

> Spec drift detected in {N} domain(s). These do not block shipping but should be addressed.
>
> **Now (blocking):** Fix any `stale` references — they indicate broken spec links.
> **Post-milestone (recommended):** Update the specs of the domains with gaps or uncovered files.

Append a `## Spec Drift` section to `.planning/codebase/RISK-CONTEXT.md` (or create it if absent):

```markdown
## Spec Drift — Phase {N}

> Checked on {date} after verify-work passed.

| Domain | Type | Action |
|--------|------|--------|
{rows}
```

If no drift:

> ✅ No spec drift. Phase implementation is consistent with existing OpenSpec specifications.
</step>

</process>
