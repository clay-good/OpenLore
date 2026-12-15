# Tasks

## 1. Count

- [x] 1.1 In `computeSymbolChangedSet` (`src/core/services/symbol-changed-set.ts`), mark a symbol
      `provenNeutral` when its span text differs between the base and the working tree and its
      normalized hash is equal. Test: `src/core/services/symbol-changed-set.test.ts`. Done when a
      re-indented function is counted, an untouched function is not, and a function with one
      changed operator is `changed`.
- [x] 1.2 Add `provenNeutral: { symbols, files, sample }` to `ChangeGranularityReceipt` in
      `granularityReceipt` (same file), with `sample` bounded by `GRANULARITY_FALLBACK_SAMPLE`.
      Test: `src/core/services/symbol-changed-set.test.ts`. Done when a file kept whole adds
      nothing to the count and the output is identical across two runs.
- [x] 1.3 Add fixtures to `src/core/services/symbol-changed-set.test.ts`: a string-literal edit, a
      Python block moved out of an `if`, and a file with a parse error. Done when none is counted
      as neutral.

## 2. Surfaces

- [x] 2.1 State the count in a mixed diff in `src/core/services/mcp-handlers/blast-radius.ts`
      (next to `granularityCaveat`). Test:
      `src/core/services/mcp-handlers/blast-radius.test.ts`. Done when a 30-symbol reformat with
      one real edit reports the neutral count and seeds only the real edit.
- [x] 2.2 Add one `info` item to the receipt in
      `src/core/services/mcp-handlers/verify-change.ts`, with whole-diff wording when nothing is
      seeded. Test: `src/core/services/mcp-handlers/verify-change.test.ts`. Done when the item is
      absent at count zero and present once otherwise.
- [x] 2.3 Confirm `beforeStop` in `src/cli/commands/hook.ts` shows the item once per session
      through the existing dedupe key. Test: `src/cli/commands/hook.test.ts`. Done when a second
      stop with the same counts prints nothing new.
- [x] 2.4 Classify `provenNeutral` in
      `src/core/services/mcp-handlers/confidence-boundary.ts` as a non-disclosure field (it is not
      a completeness signal). Test:
      `src/core/services/mcp-handlers/completeness-invariant.test.ts`. Done when the sweep passes
      and `confidenceBoundary.complete` is unchanged by the new field.

## 3. Docs and checks

- [x] 3.1 Update `docs/structural-diff.md` and `docs/mcp-tools.md`: the field, the wording, and
      the limits (comments and whitespace only). Done when both name `provenNeutral`.
- [x] 3.2 Run `npx vitest run src/pi/extension.test.ts` (MCP↔Pi parity guard; `blast_radius` and
      `verify_change` gain a field) and `openspec validate add-behavior-neutral-change-verdict`.
      Done when both pass.

## 4. Found while building (accuracy of the proof rule)

- [x] 4.1 Comments that tools or the run time read are hashed as code
      (`src/core/analyzer/symbol-content-hash.ts`): Rust doc comments, PHP docblocks, JSDoc type
      tags in JavaScript files, every comment of a Go file that imports `"C"`, license and
      copyright headers, generated-file markers, `/*#__PURE__*/`, `# noqa` and `# type: ignore`
      after other comment text, and more lint, format and coverage directives. A kept comment is
      hashed as one token with its text. Test: `src/core/analyzer/symbol-content-hash.test.ts`.
- [x] 4.2 Kotlin, Scala, Swift: a line break inside an expression is hashed, because it can end
      the statement and the grammar does not say so. Test: same file.
- [x] 4.3 A file whose mode changed is not a neutral file, and the whole-diff wording needs every
      file the diff names (untracked files included) to be a neutral file. Tests:
      `src/core/services/symbol-changed-set.test.ts`,
      `src/core/services/mcp-handlers/proven-neutral.e2e.test.ts`.
- [x] 4.4 The before-stop line is a statement: no action, never an open finding, not counted by
      `openlore status` (`isStatement` in `src/core/services/hook-session.ts`).

Notes: the task 2.1 test with a real 30-symbol reformat is in
`src/core/services/mcp-handlers/proven-neutral.e2e.test.ts` (real git and a real index);
`blast-radius.test.ts` holds the wiring test, because that file stubs git.

