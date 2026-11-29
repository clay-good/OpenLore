# Tasks

## 1. Base commit

- [x] 1.1 In `writeSession` (`src/core/services/hook-session.ts`), also write
      `last-session.json` (session id, current head) in `deliveredDir`, atomically, and keep it out
      of the 7-day prune. Test: `src/core/services/hook-session.test.ts`. Done when a write updates
      the file and a prune leaves it in place.
      As built: the file also holds the decision ledger's size (the decision cursor) and the
      different session before the newest writer, so a session whose first write came from another
      moment still finds its base. HEAD is asked before the record lock is taken.
- [x] 1.2 Add `previousSessionHead(root, sessionId)`: the head in `last-session.json` when its
      session id differs from `sessionId`, read before this session's first write. Test: same
      file. Done when a new session gets the old head, the same session gets nothing, and a missing
      or malformed file gets nothing.

## 2. Catch-up block

- [x] 2.1 Add `renderCatchUp(root, base)` in a new `src/core/services/session-catch-up.ts`. It
      calls `handleBriefingSince`, the decision store, and `recall`'s anchor verdicts, and returns
      the 5 lines or nothing. Test: `src/core/services/session-catch-up.test.ts`. Done when a
      fixture with one hub change prints it, and a fixture with only ordinary changes prints nothing.
      As built: a symbol is named only when the briefing's symbol changed-set proved it changed or
      added (a module-level edit names nothing); decisions come from the ledger after the cursor.
- [x] 2.2 A base that is not an ancestor of HEAD returns one "not assessed" line with the reason.
      Test: same file. Done when a rebased fixture gets the line and no symbol lines.
- [x] 2.3 Print the block in `buildInjection` (`src/cli/commands/orient-inject.ts`) on the first
      prompt, after the slim digest, inside `contextInjection.tokenBudget`. Test:
      `src/cli/commands/orient-inject.test.ts`. Done when the first prompt carries it, the second
      does not, and an over-budget case keeps the task block.
      As built: `buildCatchUp` in `orient-inject.ts`, printed by `injectOutput` (`orient.ts`, where
      the session id and the digest are); test `src/cli/commands/orient-inject-catch-up.test.ts`.
      The ranking parses every changed file twice and took 8.8 s on a 5-commit range of this
      repository, past the moment's 3 s limit, so it runs in a detached
      `orient --background-catch-up` worker (`session-catch-up-worker.ts`). The first prompt waits
      up to 1.5 s; a result not ready then is printed once on a later prompt of the session.

## 3. Proof from use

- [x] 3.1 In this repository, start a session after merging 5 commits from main and record the
      block by hand against `git log`. Done when the PR body holds the block and each line is correct.
