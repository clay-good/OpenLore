# Tasks

- [x] 1.1 Read the Next.js conventions (pages router, app router segment files, route methods, middleware, instrumentation) from the file path.
- [x] 1.2 Require proof of a Next.js app per app root, and an export by that name in masked text.
- [x] 1.3 Root them in `deadCodeIds`, `find_dead_code` and `entryPointReason`.
- [x] 1.4 Tests: unit tests for the rules, and a `verify_claim` test that fails without the change.
- [x] 1.5 Review fixes: nearest app root (a monorepo package named `app`), names per file kind, `_private` folders, `src/` ignored beside a root `pages/` or `app/`, `pageExtensions`, no `peerDependencies`, top-level declarations only, `export { a as GET }` roots `a`, `proxy`, `instrumentation-client`, `reportWebVitals`, wrapped default exports, and one read of each file's exports.
- [x] 1.6 Second review fixes: exports hidden by an over-running mask (a backtick in JSX text) are read from their own lines; linear-time export scanning; multi-line wrapped default exports; `export const GET = handler`; `mdx-components`.
