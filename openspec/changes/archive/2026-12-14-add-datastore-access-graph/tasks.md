# Tasks: datastore access sites and migration targets

## 1. Access-site facts

- [x] 1.1 Add a closed pattern table for ORM query calls (Prisma, TypeORM, Drizzle, SQLAlchemy, JPA) and static SQL literals to `src/core/analyzer/schema-extractor.ts`; emit `{ table, columns?, access, file, line, enclosingFunction, confidence }`. Test: `src/core/analyzer/schema-extractor.test.ts`. Done when one fixture per ORM yields the correct read/write class, `SELECT *` yields columns `unknown`, and a run-time-built query yields `unresolvable` with its line.
- [x] 1.2 Store the sites with the schema inventory in `src/core/analyzer/analysis-core.ts` (the `extractSchemas` call) so handlers read them from the cached analysis. Test: `src/core/analyzer/schema-extractor.test.ts`. Done when a second analyze run returns byte-identical sites and a hostile SQL-literal file completes within the per-file budget.
- [x] 1.3 List files that import a data-access library outside the pattern table as not scanned. Test: `src/core/analyzer/schema-extractor.test.ts`. Done when such a fixture file appears in the not-scanned list and adds no site.

## 2. Migration targets

- [x] 2.1 New `src/core/services/migration-targets.ts`: from the diff, list dropped or narrowed tables and columns in raw SQL migration files (pattern-based) and in removed or narrowed ORM model fields (compare `extractSchemas` output at the merge-base, read through `src/utils/git-blobs.ts`). Test: new `src/core/services/migration-targets.test.ts`. Done when `DROP COLUMN`, `DROP TABLE`, a type narrowing and a removed Prisma field each yield one target, and an unreadable statement is counted as not assessed.
- [x] 2.2 In the same file, join each target to its access sites, enclosing functions and reaching tests (reuse `src/core/services/mcp-handlers/test-impact.ts`). Test: `src/core/services/migration-targets.test.ts`. Done when a dropped column with three readers names all three with file and line, and a column with no site reads "no reference found in the index".

## 3. Delivery on existing answers

- [x] 3.1 Add `datastoreAccess` and `datastoreNotAssessed` to `src/core/services/mcp-handlers/blast-radius.ts`. Test: `src/core/services/mcp-handlers/blast-radius.test.ts`. Done when a diff that edits a writer function lists its table, and both fields are absent when the diff touches no datastore code.
- [x] 3.2 Register `migration-target-still-used` (advisory) in `FINDING_CODE_REGISTRY` in `src/core/services/mcp-handlers/enforcement-policy.ts` and emit it from `src/core/services/mcp-handlers/verify-change.ts`. Tests: `enforcement-policy.test.ts`, `verify-change.test.ts`. Done when the drop-column fixture yields one finding with function, file, line and tests, and a target with no site yields no finding.
- [x] 3.3 Classify `datastoreNotAssessed` in `src/core/services/mcp-handlers/confidence-boundary.ts`. Test: `completeness-invariant.test.ts`. Done when an unresolvable site makes `confidenceBoundary.complete` false.

## 4. Parity and docs

- [x] 4.1 Update the MCP↔Pi parity guard for the new `blast_radius` and `verify_change` fields in `src/pi/extension.test.ts`. Done when the parity test passes.
- [x] 4.2 Document the fields, the finding and the limits in `docs/mcp-tools.md` and `docs/cross-domain-impact.md`. Done when `src/doc-claim-sync.test.ts` passes.

## As built

- **1.1–1.3 live in new files**, not in `schema-extractor.ts`: `src/core/analyzer/datastore-tokens.ts` (a linear tokenizer) and `src/core/analyzer/datastore-access.ts` (the pattern table). `schema-extractor.ts` gained only `parseSchemaSource`. The tests are in `datastore-access.test.ts`.
- **SQL text is not parsed.** The proposal resolved static SQL literals. The build is stricter: a SQL-shaped string, static or built at run time, is an `unresolvable` site with its line, and names no table. A target reports a literal that contains its name as a text fact (`notAssessed.sqlLiteralsNamingIt`), never as a use. `SELECT *` therefore has no site of its own; the "columns unknown" case is a call that selects no column list (`findMany()`, a wildcard `select()`), reported as a table-level `partial` site.
- **`enclosingFunction` is joined at read time** from the call graph, because the extractors run before the call graph is built. The cached site holds file and line.
- **1.2** The sites are a separate artifact, `datastore-access.json`, written beside the schema inventory.
- **2.1** A third status, `not assessed`, is used when no resolved site names a target but a site exists that could. `RENAME` and type changes are targets too. Migrations written as code (Alembic, TypeORM QueryRunner) and rollback files are counted, not read as targets.
- **3.1 / 3.2** The writer-function and drop-column cases run on a real analyzed repository in `migration-targets.test.ts`; `blast-radius.test.ts` and `verify-change.test.ts` hold the unit cases.
- **4.1** The Pi extension passes `structuredContent` through, so the parity guard passes with no edit to `src/pi/extension.test.ts`.

