# Root the functions Next.js calls by convention

## Why

Next.js calls `getServerSideProps`, a page's default export, `generateMetadata`, route methods and
`middleware` by file and export name. Nothing in the repository calls them, so `verify_claim dead`
confirmed them dead and `find_dead_code` listed them. Found in the end-to-end review of
`fix-unproven-absence-verdicts` (PR #848).

## What changes

- A function is a liveness root when its file sits where Next.js reads it, its app root has a
  `next.config.*` or a `package.json` that depends on `next`, and the file exports it by a name
  Next.js calls there (or as the default export, where Next.js calls that).
- `verify_claim dead` refutes it; `safe-to-change` is `unverifiable` and names the convention;
  `find_dead_code` counts it in `rootKinds.frameworkConventions`.

## Impact

`src/core/services/mcp-handlers/framework-conventions.ts` (new) and `reachability.ts`.
