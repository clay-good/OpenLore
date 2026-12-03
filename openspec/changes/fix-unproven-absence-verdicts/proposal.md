# Never turn "no caller found" into "no caller exists"

> Priority: P0 (first) · Not built
> Reaches the agent through: `verify_claim`, `analyze_impact`, `blast_radius`, `find_dead_code`, the leaf and low-risk lists, contract findings, and the stop hook
> Why it helps the agent: an answer that says "dead", "safe", "no caller" or "complete" is true, or it says what it could not check.
> Evidence (2026-11-30, OpenLore 3.9.0): OpenLore's own source; repository B, a private TypeScript application of about 1,300 source files; repository C, a private Python project of about 1,150 source files. Private code is never committed: tests reproduce its shapes in fixtures.

## Problem

Measured on 3.9.0. The TypeScript compiler's references were the independent check.

| Test | Result |
|---|---|
| 300 sampled functions (OpenLore, repository B) | 33 with call sites were `confirmed` `safe-to-change`, and 12 were `confirmed` `dead`. A few may only call themselves |
| A rule helper in repository B | 40 real calls from a module-level array. `confirmed` dead and safe, with `complete: true` |
| A 10-line Python file | `public_target` is called by `_private_caller`. `confirmed` dead and safe |
| A live route handler that serves a declared operation | `confirmed` safe to change |
| 4 agent runs that added a required API field | 4 of 4 told the user that nothing in the repository calls the endpoint. A client file does |

The code reads a missing edge as proof. `verifySafeToChange` (`claim-verification.ts`) confirms on
zero resolved callers. `recommendStrategy` (`graph.ts`) gives "refactor freely". The leaf list
(`graph.ts`) says "safe to delete after confirmation". `endpoint-consumed`
(`claim-kinds-graph.ts`) refutes on zero matched clients. `NoFalseCompleteness` covers only a
*known* gap, and a dropped edge leaves no record.

## What changes

- **A second source for every absence answer.** Before an answer says none, OpenLore checks the working tree for uses of the name that the graph does not explain. `design.md` has the rule, the three drafts that were tested, and the cases they missed.
- **Count uses, not only calls.** A renamed import, a destructured dynamic import, a re-export, a same-name string, an object key, and an interface or base-class member are uses. A file that declares the same name is still searched.
- **`dead` keeps its reachability rule.** It also needs zero unexplained uses. A chain of dead functions can still be confirmed, so `verify_claim` and `find_dead_code` agree.
- **Liveness roots are never safe to change.** Contract and framework route handlers, gRPC and GraphQL handlers, deployed symbols, `main`, and functions in config-wired files: the same root set as `deadCodeIds`.
- **Every absence answer follows the rule** (table in `design.md`): `verify_claim` (`dead`, `safe-to-change`, `tested`, `endpoint-consumed`), `analyze_impact` (`complete`, `riskLevel`, strategy), `blast_radius`, `find_dead_code`, the leaf and low-risk lists, and contract and federation findings.
- **Implicit calls are never proof of absence.** Python dunder methods, methods that override or implement a type OpenLore cannot see (a library base class or interface), and functions called only from module code whose file OpenLore cannot show is loaded are `unverifiable` for `dead` and `safe-to-change`.
- A contract finding says "no caller was found", never "no caller". It names each unmatched mention of the path, matched segment by segment, with `{param}` matching any segment.

## What does not change

- Verdict names and fields keep their names. No new MCP tool, service, network call or LLM. Enforcement stays opt-in.
- A `refuted` answer still needs only one resolved use.

## Limits we disclose

- Common names give more `unverifiable` answers. That is the intended trade. In the closest draft, 38 of 50 unused functions and 16 of 35 unused methods could still be confirmed. The final rule is stricter.
- Where OpenLore cannot parse a language, comments and strings also count as uses.
- Without git, or when the search fails or reaches its cap, the answer is `unverifiable`.
- Reflection, generated names and other repositories stay invisible, and stay disclosed.

## Depends on

Nothing. It ships first, and protects against extractor gaps that are still unknown. `gate-releases-on-agent-outcomes` group 1 then keeps it from regressing.
