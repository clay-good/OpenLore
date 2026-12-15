# Cross-Domain Impact Analysis (Code ↔ Infrastructure)

> Spec 17. Deterministic, offline. No API key, no network.

OpenLore parses application code **and** nine Infrastructure-as-Code ecosystems
(Terraform, Pulumi, Kubernetes, CloudFormation, CDK, CDKTF, Ansible, Helm, Azure Bicep) onto
**one shared graph** — the same `FunctionNode` / `CallEdge` primitives back both. Cross-domain
impact analysis traverses that unified graph end-to-end, so a single query answers
questions a code-only navigator or a grep-based agent structurally cannot:

- **What infrastructure does this code provision?** (forward / blast radius)
- **What code breaks if I change this resource?** (reverse / governing code)

## The connecting edge

Application code and infrastructure used to be disconnected components: both lived in the
graph, but nothing linked them. Spec 17 adds the one deterministic edge that crosses the
boundary — for **embedded IaC** (Pulumi/CDK/CDKTF, where resources are declared *inside*
code), the enclosing code function gets a `references` edge to each resource it provisions:

```
handleProvisionRequest ──calls──▶ deployBucket
                                      │ references (code → infra)
                                      ├──────────▶ Bucket:logs            [Pulumi]
                                      └──────────▶ BucketPolicy:logs-policy [Pulumi]
                                                        │ references (infra → infra)
                                                        ▼
                                                   Bucket:logs
```

The link is purely structural (line containment — the resource is lexically inside the
function), so it is deterministic and requires no matching heuristics. Standalone IaC
(`.tf` / `.yaml` files with no co-located code) has no enclosing function and stays an
infra-only component, exactly as before.

Because the existing graph traversal already walks `references` edges, `analyze_impact`,
`get_subgraph`, and `orient` cross the boundary with **no new tool** — only typed output.

## Reproducible example

Fixture: [`src/core/analyzer/iac/fixtures/cross-domain/app.ts`](../src/core/analyzer/iac/fixtures/cross-domain/app.ts)

```ts
import * as aws from "@pulumi/aws";

export function handleProvisionRequest() {
  return deployBucket();
}

function deployBucket() {
  const logs = new aws.s3.Bucket("logs", { acl: "private" });
  const policy = new aws.s3.BucketPolicy("logs-policy", {
    bucket: logs.id,
    policy: logs.arn,
  });
  return policy;
}
```

### Forward — `analyze_impact("handleProvisionRequest")`

The blast radius now spans infrastructure. Code neighbors stay in the pure-code chains;
infra neighbors are surfaced separately, clearly typed and ecosystem-tagged:

```jsonc
{
  "symbol": "handleProvisionRequest",
  "blastRadius": { "total": 3, "upstream": 0, "downstream": 1, "infrastructure": 2 },
  "downstreamCriticalPath": [ { "name": "deployBucket", "file": "src/app.ts", "depth": 1 } ],
  "crossDomain": {
    "reachesInfrastructure": true,
    "ecosystems": ["Pulumi"],
    "infrastructure": [
      { "nodeType": "infrastructure", "name": "Bucket:logs",            "ecosystem": "Pulumi", "direction": "downstream", "depth": 2 },
      { "nodeType": "infrastructure", "name": "BucketPolicy:logs-policy", "ecosystem": "Pulumi", "direction": "downstream", "depth": 2 }
    ]
  }
}
```

### Reverse — `analyze_impact("Bucket:logs")`

"What code breaks if I change this bucket?" The provisioning code shows up as the
resource's upstream chain, and the dependent infrastructure (the bucket policy that
references it) shows up as a typed upstream `crossDomain` neighbor:

```jsonc
{
  "symbol": "Bucket:logs",
  "language": "Pulumi",
  "blastRadius": { "total": 3, "upstream": 2, "downstream": 0, "infrastructure": 1 },
  "upstreamChain": [
    { "name": "deployBucket",           "file": "src/app.ts", "depth": 1 },
    { "name": "handleProvisionRequest", "file": "src/app.ts", "depth": 2 }
  ],
  "crossDomain": {
    "reachesInfrastructure": true,
    "ecosystems": ["Pulumi"],
    "infrastructure": [
      { "nodeType": "infrastructure", "name": "BucketPolicy:logs-policy", "ecosystem": "Pulumi", "direction": "upstream", "depth": 1 }
    ]
  }
}
```

## Code and the datastore

The same question crosses a second boundary: **which code reads or writes a table, and what breaks
if a migration drops a column?** `openlore analyze` records every table access that the syntax
proves, and `blast_radius` and `verify_change` join a diff to those sites. There is no new tool.

| Question | Field | Where |
|---|---|---|
| Which tables do the functions I changed read or write? | `datastoreAccess.functions` | `blast_radius`, `verify_change` |
| I edited a model. Which code uses it? | `datastoreAccess.models` | `blast_radius`, `verify_change` |
| The diff drops, renames or narrows a table or column. Who still uses it? | `datastoreAccess.targets` | `blast_radius`, `verify_change` |
| What could not be resolved? | `datastoreNotAssessed` | `blast_radius`, `verify_change` |

**What counts as proof.** A site is reported only for a closed list of call shapes on a model the
schema inventory knows: Prisma (`prisma.invoice.findMany`), TypeORM (typed repositories,
`getRepository(Entity)`, static entity methods), Drizzle (`.from(table)`, `.insert(table)`,
`table.column`), SQLAlchemy (`session.query(Model)`, `select(Model)`, `Model.column`) and JPA /
Spring Data (repository interfaces, derived query names, `em.find(Entity.class)`). Each site has
a class `read`, `write` or `ddl`, and a confidence:

| Confidence | Meaning |
|---|---|
| `resolved` | The table is known and `columns` is the complete list the call names. |
| `partial` | The table is known; the columns are not (`findMany()` with no `select`, a wildcard). |
| `unresolvable` | A datastore call whose table is not proven. It names no table. It is counted in `datastoreNotAssessed.sites` with its file, line and reason. |

SQL text in a string is **not parsed**: a static statement and one built at run time are both
`unresolvable`. A dynamic table name, a query builder with string names, and an object saved
through a generic entity manager are also `unresolvable`. A file that imports another data-access
library (Knex, Sequelize, Mongoose, Django ORM, …) is listed in `datastoreNotAssessed.notScannedFiles`.

**Migration targets.** A target comes from two places: a statement in a changed raw `.sql` file
(`DROP TABLE`, `DROP COLUMN`, `RENAME`, `ALTER COLUMN … TYPE`, `SET NOT NULL`, MySQL `MODIFY` /
`CHANGE`), and a field or model removed or narrowed in a changed model file, compared with the
merge-base. A new file that git does not track yet is read too. Each target has one status:

| Status | Meaning |
|---|---|
| `still used` | At least one resolved site names it. `usedBy` lists function, file and line; `tests` lists the test files that reach those functions. `verify_change` raises `migration-target-still-used`. |
| `no reference found in the index` | No site names it, and the index holds no partial or unresolved site that could. This is not "unused": files outside the pattern table are listed in `datastoreNotAssessed.notScannedFiles`. |
| `not assessed` | No resolved site names it, but a site exists that could: a table-level site, a site whose table is not proven, or SQL text that contains the name. The counts are on the target. |

`migration-target-still-used` is advisory by default. An `enforcement.policy` entry can make it
blocking or turn it off.

**Limits.** The join is by declared name, not by type analysis, so it is a lower bound. Statements
the SQL reader does not know (`DO` blocks, procedures, dialect-specific forms) are counted in
`datastoreNotAssessed.migrationStatements`. Migrations written as code (Alembic `op.drop_column`,
TypeORM `queryRunner.dropColumn`) are counted in `datastoreNotAssessed.migrationCalls` and are not
read as targets. Rollback files and sections (`.down.sql`, `-- +goose Down`, `-- migrate:down`) are
counted and are not targets. Sites of files edited after the last analyze are read again at query
time, up to a disclosed limit. No SQL runs, and no database is contacted.

## Guarantees

- **Additive & typed** — existing code-only `analyze_impact` output is unchanged; the
  `crossDomain` block (and `blastRadius.infrastructure`) appears only when infrastructure is
  actually reached. Infra nodes never leak untyped into the code chains.
- **Deterministic & offline** — pure static analysis over the local graph; identical across
  rebuilds.
- **No schema change** — IaC already shares the graph primitives; the only addition is the
  code→infra `references` edge and typed surfacing.

Tested in [`src/core/analyzer/iac/cross-domain.test.ts`](../src/core/analyzer/iac/cross-domain.test.ts)
(connecting edge, reachability, determinism, standalone-IaC isolation) and the
`analyze_impact` cross-domain block in
[`src/core/services/mcp-handlers/graph.test.ts`](../src/core/services/mcp-handlers/graph.test.ts).
