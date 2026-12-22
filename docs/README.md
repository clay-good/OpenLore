# OpenLore documentation — index

> The map from **what you want to do** to the **one canonical page** that answers it. When two pages
> cover the same concept, the one marked **canonical** is the source of truth; the other cross-links to
> it. (Change: `refine-happy-path-and-defaults` / DocumentationSingleSourceOfTruth.)

New here? Start with [install.md](install.md) — one command wires your agent and builds the index.

## Get started

| I want to… | Canonical page |
|------------|----------------|
| Install OpenLore and wire my coding agent (one command) | **[install.md](install.md)** |
| Understand *why* to wire an agent and what it gains | [agent-setup.md](agent-setup.md) (concept; setup steps live in [install.md](install.md)) |
| Turn on an opt-in feature ("where do I turn on X?") | `openlore features` — see [cli-reference.md](cli-reference.md#features-whats-on-and-how-to-turn-on-the-rest) |
| Configure `.openlore/config.json` | **[configuration.md](configuration.md)** |
| Let my agent inspect the repo and propose a configuration | [configuration-assistant.md](configuration-assistant.md) |
| Choose / configure an LLM provider (optional) | **[providers.md](providers.md)** |
| Fix a setup problem | [TROUBLESHOOTING.md](TROUBLESHOOTING.md) (and `openlore doctor`) |
| Know what is verified on Windows | [windows-support.md](windows-support.md) |

## Navigate the code (the read face)

| I want to… | Canonical page |
|------------|----------------|
| Use the MCP tools (orient, search, impact, …) | **[mcp-tools.md](mcp-tools.md)** |
| Search code by meaning (semantic / GraphRAG) | [semantic-search.md](semantic-search.md) |
| Find unreachable / dead code | [reachability-dead-code.md](reachability-dead-code.md) |
| Pick the tests a change should run | [test-impact-selection.md](test-impact-selection.md) |
| Find important code no test reaches | [coverage-gaps.md](coverage-gaps.md) |
| See what changes together / churn | [change-coupling.md](change-coupling.md) |
| Review a diff structurally | [structural-diff.md](structural-diff.md) |
| Know which files are generated, and their source | [generated-files.md](generated-files.md) |
| Catch invented imports, exports, and packages | [phantom-references.md](phantom-references.md) |
| See when a diff weakens a test, a suppression, or a check config | [check-weakening.md](check-weakening.md) |
| Learn when code you read changed under you, or an edit loops | [session-ledger.md](session-ledger.md) |
| Trace impact across code ↔ infrastructure | [cross-domain-impact.md](cross-domain-impact.md) |
| Map cross-service API topology | [cross-service-topology.md](cross-service-topology.md) |
| Check API contracts (OpenAPI, protobuf, GraphQL) against the code | [contracts.md](contracts.md) |

## Govern a change (the write / check face)

| I want to… | Canonical page |
|------------|----------------|
| Enforce import-boundary / architecture rules | [architecture-invariants.md](architecture-invariants.md) |
| Detect spec ↔ code drift | [drift-detection.md](drift-detection.md) |
| Drive spec-tagged tests | [spec-tests.md](spec-tests.md) |
| Gate commits / wire CI | [ci-cd.md](ci-cd.md) · [preflight.md](preflight.md) |
| Dogfood the governance gates | [governance-dogfooding.md](governance-dogfooding.md) |

## Languages & infrastructure

| I want to… | Canonical page |
|------------|----------------|
| Know what OpenLore extracts per language (matrix, add-a-language) | **[language-support.md](language-support.md)** |
| Understand Infrastructure-as-Code support | [iac.md](iac.md) |

## Specs & OpenSpec

| I want to… | Canonical page |
|------------|----------------|
| Know which spec files OpenLore reads (OpenSpec, Spec Kit, BMAD, ADR folders, plain requirements, test titles), the limits, and what works with none | **[spec-sources.md](spec-sources.md)** |
| Integrate OpenSpec into a workflow, and see the spec files OpenLore writes | [OPENSPEC-INTEGRATION.md](OPENSPEC-INTEGRATION.md) |
| See which requirements link to code (spec link index) | [spec-link-index.md](spec-link-index.md) |

## Reference & internals

| Topic | Page |
|-------|------|
| CLI commands (full reference) | [cli-reference.md](cli-reference.md) |
| Programmatic API | [api.md](api.md) |
| Output formats | [output.md](output.md) |
| Pipeline / architecture | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Core algorithms | [ALGORITHMS.md](ALGORITHMS.md) |
| Design philosophy | [PHILOSOPHY.md](PHILOSOPHY.md) |
| Local provenance (git/PR metadata) | [provenance.md](provenance.md) |
| Repository execution security review for v3.11.2 | [security/repository-execution-review.md](security/repository-execution-review.md) |
| SCIP export | [scip-export.md](scip-export.md) |
| Shareable graph bundle | [shareable-bundle.md](shareable-bundle.md) |
| Multi-repo federation | [federation.md](federation.md) |
| Interactive graph viewer | [viewer.md](viewer.md) |
| Refactoring workflow | [REFACTORING-WORKFLOW.md](REFACTORING-WORKFLOW.md) |
| Agentic workflows | [agentic-workflows/README.md](agentic-workflows/README.md) · [BMAD](agentic-workflows/BMAD.md) |

## Project & maintainer notes

Not part of the user happy path: [publishing.md](publishing.md) · [AGENT-BENCHMARKS.md](AGENT-BENCHMARKS.md) ·
[performance-envelope.md](performance-envelope.md) ·
[configuration-assistant-agent-trial.md](configuration-assistant-agent-trial.md)
