# Read HTTP clients and signatures from the syntax tree, and fix the return-type rule

> Priority: P1 · Not built
> Reaches the agent through: contract findings at stop, `certify_service_contract`, `verify_change`, `analyze_impact`, `find_dead_code`, the before-edit briefing
> Why it helps the agent: a contract change names its real client, and a signature verdict never calls a breaking change safe.

## Problem

Three text rules cut at the wrong place, and one rule is backwards:

| Code | Result |
|---|---|
| `fetch` options read as `[^}]{0,4000}` (`http-route-parser.ts:234`); the axios config the same way (`:274`) | A nested `headers: {...}` or options passed as a variable are not detected. A bare call, flat options and `JSON.stringify({...})` alone are detected |
| `extractDeclaration` (`call-graph-extract.ts:204-220`) stops at the first `{` and caps at 300 characters; `public-surface.ts:204` and `:208` cut again | `Promise<{ total: number }>` and `({ a }: Opts)` are stored cut off, so a type-only edit raises `signature-unprovable` |
| Return types in `classifySignatureChange` (`public-surface.ts:326-334`) | `string \| number` to `string` is called breaking, and `string` to `string \| number` is called non-breaking. For callers it is the other way round: the second is a false "safe" |
| `file-briefing.ts:646` | Before an edit to `openapi.yaml`: "No test the index links asserts on its symbols" |

The first one changed what agents told the user. Each group had 4 runs of the same task:

| Client code | With OpenLore | Plain Claude |
|---|---|---|
| Not detected (`headers: {...}`) | 4 of 4 said no caller exists (false) | 0 of 4 |
| Detected | 4 of 4 named the client file and line (true) | 0 of 4 |

No run edited the client: the benefit shown is a true warning, not a repair. How common the missed
forms are in other repositories was not measured.

## What changes

- **HTTP clients from the syntax tree**: `fetch` and axios (methods and the config form), with a literal or template-literal URL and an inline options object of any depth, or a same-file `const` object.
- **Method rules.** No options, or options without `method`: `GET` (the Fetch default). Options that cannot be read: `UNKNOWN`, which matches each method of the same path, only names a consumer, and never creates a payload finding.
- **Payload rules** for each form are in the scenarios. A shorthand or variable body is "not assessed" and counted, never a missing field.
- Reuse the Pass-1 syntax tree within `parseWithBudget` limits. The same calls feed contract consumers, HTTP edges, route liveness and the federation resolver.
- **Signatures from the declaration node**, with balanced `<>`, `()`, `[]` and `{}`, and no 300-character cut. A signature that must be shortened is marked shortened and is never compared.
- **Return types by position.** A wider return type is breaking for callers (new code `return-type-widened`). A narrower one is not, except on a member of an interface or abstract class, where implementers must also return it. So any return-type change on such a member is breaking. `unknown` and `any` count as the widest types.
- The "no test asserts" line counts code symbols only, using `isProjectedLanguage`.

## What does not change

- Literal matching stays: no fuzzy paths. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- The registered code `return-type-narrowed` keeps its name.

## Limits we disclose

- Not read: a base URL from another file or from config, an `axios.create` instance, string concatenation, wrappers around `fetch`, `.vue` and `.svelte` files, and Java and C# clients. The contract finding names their path mentions through `fix-unproven-absence-verdicts`.
- Type comparison is by union members and names, not a type checker. Anything it cannot prove stays `signature-unprovable`, with both complete types shown.

## Depends on

`fix-unproven-absence-verdicts`, which covers the forms still not read. The 24-edit fixture from `gate-releases-on-agent-outcomes` task 1.2 is reused here.
