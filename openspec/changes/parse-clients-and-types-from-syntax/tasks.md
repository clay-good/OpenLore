# Tasks — read HTTP clients and signatures from the syntax tree, and fix the return-type rule

## 1. HTTP clients

- [ ] 1.1 Replace the `fetch` and axios-config patterns with a syntax-tree reader. Test: `http-route-parser.test.ts`, with these forms: bare call, flat options, `JSON.stringify({...})` body, nested `headers`, same-file `const` options, options from a parameter, template-literal URL, axios config with nested headers. Done when each gives the method and payload result in the scenarios.
- [ ] 1.2 Check the readers that share these calls: contract consumers, HTTP edges, route liveness and the federation resolver. Done when the `headers` client is a consumer of the operation, and its route handler is not reported dead.

## 2. Signatures and types

- [ ] 2.1 Store signatures from the declaration node, with no cut and a shortened flag. Re-extract every file through the extractor stamp. Test: from `analyze` to the verdict, not only the classifier. Done when `Promise<{ total: number }>` and a destructured parameter are stored whole.
- [ ] 2.2 Fix the return-type rule by position, and register `return-type-widened`. Update `public-surface.test.ts` lines that expect the old direction. Done when the scenarios pass, and `Promise<unknown>` to `Promise<{ total: number }>` on a function is non-breaking.
- [ ] 2.3 Filter non-code symbols in `file-briefing.ts` with `isProjectedLanguage`. Done when an edit to `openapi.yaml` or a Terraform file gives no test line.

## 3. Prove it

- [ ] 3.1 Replay the 24-edit fixture. Done when all 13 breaks are still found, no finding shows a cut-off type, and the harmless type-only edit gives no finding.
- [ ] 3.2 Re-run the contract agent task with the `headers` client, 4 runs per group, after asking the owner (paid runs). Done when at least 3 of 4 OpenLore runs name the client and 0 say there is no caller.
