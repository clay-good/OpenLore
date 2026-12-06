# Tasks — give `orient` a fixed number of git processes for provenance

## 1. Batch

- [x] 1.1 Add the batched function in `served-content.ts`. Test: `served-content.test.ts`. Done when clean, changed, untracked, renamed, quoted, missing, directory and Windows-style paths get the same labels as the current function.
- [x] 1.2 Use it at every call site, including `specCorpusContentProvenance` and `semantic.ts`. Done when no loop starts a git process per file.

## 2. Prove it

- [x] 2.1 Add a test that counts the git processes of one `orient` call on a fixture with 20 and with 200 decision files. Done when, after base resolution, provenance uses at most 2 in both, and base resolution runs once.
- [x] 2.2 Record OpenLore's `orient` time before and after, 5 runs each, on the same machine. Done when the answers are identical, and the result is in the PR.
