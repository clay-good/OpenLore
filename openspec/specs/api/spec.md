# API Specification

## Purpose

This document specifies the programmatic (embeddable) API exposed by `src/api/` — the in-process
functions (`openloreInit`, `openloreAnalyze`, `openloreGenerate`, `openloreDrift`, `openloreRun`, …)
a host process calls to drive OpenLore.
OpenLore is a local-first CLI/library; it exposes no networked HTTP API and performs no user
authentication (see `overview` and `mcp-security`). Credentials appear only as LLM-provider API
keys read from the environment.

## Requirements

### Requirement: Functionconfiguration

The API SHALL support `openloreInit(options?: InitApiOptions): Promise<InitResult>` to initialize OpenLore in a project directory: it detects the project type, creates `.openlore/config.json` and the `openspec/` directory structure, and makes sure `.openlore/` is in `.gitignore`.

**Request:**

```json
{
  "force": "boolean",
  "openspecPath": "string",
  "rootPath": "string",
  "configPath": "string",
  "quiet": "boolean",
  "onProgress": "ProgressCallback"
}
```

**Response:**

```json
{
  "configPath": "string",
  "openspecPath": "string",
  "projectType": "string",
  "created": "boolean"
}
```

#### Scenario: InitializeConfiguration
- **GIVEN** No existing configuration
- **WHEN** `openloreInit()` is called
- **THEN** The configuration file is created and the paths are returned with `created: true`
- **AND** `.openlore/` is added to `.gitignore` when it is not already there

#### Scenario: ExistingConfigurationIsKept
- **GIVEN** An existing configuration and `force` not set
- **WHEN** `openloreInit()` is called
- **THEN** The existing configuration is not changed and the result has `created: false`

#### Scenario: OverwriteExistingConfiguration
- **GIVEN** Existing configuration with `force: true`
- **WHEN** `openloreInit()` is called
- **THEN** Existing configuration is overwritten

### Requirement: Functionanalysis

The API SHALL support `openloreAnalyze(options?: AnalyzeApiOptions): Promise<AnalyzeResult>` to run static analysis on the codebase (repository map, dependency graph, analysis artifacts) with no LLM involvement.

**Request:**

```json
{
  "maxFiles": "number",
  "includePatterns": "string[]",
  "excludePatterns": "string[]",
  "force": "boolean",
  "reExtract": "boolean",
  "outputPath": "string",
  "rootPath": "string",
  "configPath": "string",
  "quiet": "boolean",
  "onProgress": "ProgressCallback"
}
```

**Response:**

```json
{
  "repoMap": "CoreRepositoryMap",
  "depGraph": "DependencyGraphResult (optional)",
  "artifacts": "AnalysisArtifacts",
  "duration": "number",
  "fromCache": "boolean",
  "degraded": "AnalyzeDegradation (optional)",
  "indexDegradations": "AnalyzeIndexDegradation[] (optional)"
}
```

#### Scenario: AnalyzeCodebase
- **GIVEN** Valid codebase
- **WHEN** `openloreAnalyze()` is called
- **THEN** Repository and dependency maps are generated

#### Scenario: AnalyzeWithCurrentCachedAnalysis
- **GIVEN** A current persisted analysis and `force` not set
- **WHEN** `openloreAnalyze()` is called
- **THEN** The cached analysis is returned with `fromCache: true` and no new analysis is performed

#### Scenario: ForceReAnalysis
- **GIVEN** Existing analysis with `force: true`
- **WHEN** `openloreAnalyze()` is called
- **THEN** Fresh analysis is performed and the result has `fromCache: false`

#### Scenario: AnalyzeWithoutConfiguration
- **GIVEN** No OpenLore configuration
- **WHEN** `openloreAnalyze()` is called
- **THEN** It throws an error that indicates the missing configuration

### Requirement: Runanalysisanalysis

The API SHALL support `runAnalysis runAnalysis(rootPath: string, outputPath: string, options: { maxFiles: number; include: string[]; exclude: string[] }): Promise<AnalysisResult>` to [partial spec — file too large to fully analyze (3 parts)] run the complete analysis pipeline including repository mapping, dependency graph building, and artifact generation.

**Request:**

```json
{
  "rootPath": "string",
  "outputPath": "string",
  "options": {
    "maxFiles": "number",
    "include": "string[]",
    "exclude": "string[]"
  }
}
```

**Response:**

```json
{
  "repoMap": "RepositoryMap",
  "depGraph": "DependencyGraphResult",
  "artifacts": "AnalysisArtifacts",
  "duration": "number"
}
```

#### Scenario: RunCompleteAnalysis
- **GIVEN** A valid rootPath and outputPath, and options including maxFiles, include, and exclude patterns
- **WHEN** runAnalysis is called
- **THEN** Returns an AnalysisResult object containing repoMap, depGraph, artifacts, and duration
- **AND** Logs the number of files found, analyzed, and skipped
- **AND** Logs the number of nodes, edges, and clusters in the dependency graph
- **AND** Logs any circular dependencies found
- **AND** Generates and saves analysis artifacts

### Requirement: Functiongeneration

The API SHALL support `openloreGenerate(options?: GenerateApiOptions): Promise<GenerateResult>` to generate OpenSpec specifications from the analysis using an LLM.

**Request:**

```json
{
  "provider": "'anthropic' | 'openai' | 'openai-compat' | 'copilot' | 'gemini' | 'gemini-cli' | 'antigravity-cli' | 'claude-code' | 'codex-cli' | 'mistral-vibe' | 'cursor-agent'",
  "model": "string",
  "apiBase": "string",
  "sslVerify": "boolean",
  "openaiCompatBaseUrl": "string",
  "timeout": "number",
  "domains": "string[]",
  "writeMode": "'replace' | 'merge' | 'skip'",
  "adr": "boolean",
  "adrOnly": "boolean",
  "mapping": "boolean",
  "dryRun": "boolean",
  "analysisPath": "string",
  "force": "boolean",
  "rootPath": "string",
  "configPath": "string",
  "quiet": "boolean",
  "onProgress": "ProgressCallback"
}
```

**Response:**

A completed run returns `{ dryRun: false, report, pipelineResult, duration }`; a dry run returns
`{ dryRun: true, report, duration }` and has no `pipelineResult`.

```json
{
  "dryRun": "boolean",
  "report": "GenerationReport",
  "pipelineResult": "PipelineResult (completed run only)",
  "duration": "number"
}
```

#### Scenario: GenerateSpecifications
- **GIVEN** Analyzed codebase
- **WHEN** `openloreGenerate()` is called
- **THEN** OpenSpec specifications are generated

#### Scenario: DryRun
- **GIVEN** Analyzed codebase with `dryRun: true`
- **WHEN** `openloreGenerate()` is called
- **THEN** Specifications are previewed without writing, and no LLM provider is called

### Requirement: Functionverification

The API SHALL support `openloreVerify(options?: VerifyApiOptions): Promise<VerifyResult>` to verify the generated specifications against the codebase.

**Request:**

```json
{
  "provider": "'anthropic' | 'openai' | 'openai-compat' | 'copilot' | 'gemini' | 'gemini-cli' | 'antigravity-cli' | 'claude-code' | 'codex-cli' | 'mistral-vibe' | 'cursor-agent'",
  "model": "string",
  "apiBase": "string",
  "openaiCompatBaseUrl": "string",
  "sslVerify": "boolean",
  "timeout": "number",
  "samples": "number",
  "threshold": "number",
  "domains": "string[]",
  "rootPath": "string",
  "configPath": "string",
  "quiet": "boolean",
  "onProgress": "ProgressCallback"
}
```

**Response:**

```json
{
  "report": "VerificationReport",
  "duration": "number"
}
```

#### Scenario: VerifySpecifications
- **GIVEN** Generated specifications
- **WHEN** `openloreVerify()` is called
- **THEN** Specifications are verified against the codebase
- **AND** LLM logs are saved only when `OPENLORE_LLM_LOGS=1`

#### Scenario: SampleVerification
- **GIVEN** Generated specifications with samples=5
- **WHEN** `openloreVerify()` is called
- **THEN** Only 5 files are sampled for verification

#### Scenario: MissingPrerequisites
- **GIVEN** No configuration, no specs, or no LLM API key
- **WHEN** `openloreVerify()` is called
- **THEN** It throws an error that names the missing prerequisite

### Requirement: Functiondrift

The API SHALL support `openloreDrift(options?: DriftApiOptions): Promise<DriftResult>` to detect drift between the codebase and the specifications and ADRs.

**Request:**

```json
{
  "baseRef": "string",
  "files": "string[]",
  "domains": "string[]",
  "llmEnhanced": "boolean",
  "provider": "'anthropic' | 'openai' | 'openai-compat' | 'copilot' | 'gemini' | 'gemini-cli' | 'antigravity-cli' | 'claude-code' | 'codex-cli' | 'mistral-vibe' | 'cursor-agent'",
  "model": "string",
  "apiBase": "string",
  "openaiCompatBaseUrl": "string",
  "sslVerify": "boolean",
  "timeout": "number",
  "failOn": "DriftSeverity",
  "maxFiles": "number",
  "rootPath": "string",
  "configPath": "string",
  "quiet": "boolean",
  "onProgress": "ProgressCallback"
}
```

**Response:** a `DriftResult`, which includes:

```json
{
  "timestamp": "string",
  "baseRef": "string",
  "totalChangedFiles": "number",
  "analyzedFiles": "number",
  "filesOmitted": "number",
  "specRelevantFiles": "number",
  "issues": "DriftIssue[]",
  "summary": "object (gaps, stale, uncovered, orphanedSpecs, adrGaps, adrOrphaned, …)",
  "hasDrift": "boolean"
}
```

#### Scenario: DetectDrift
- **GIVEN** Codebase and specifications
- **WHEN** `openloreDrift()` is called
- **THEN** Drift between code and specs is detected

#### Scenario: LlmEnhancedDriftDetection
- **GIVEN** Codebase and specifications with `llmEnhanced: true`
- **WHEN** `openloreDrift()` is called
- **THEN** LLM is used for deeper semantic comparison

#### Scenario: HandleMissingPrerequisites
- **GIVEN** The directory is not a git repository root, or the configuration file is missing
- **WHEN** `openloreDrift()` is called
- **THEN** It throws an error that names the missing prerequisite

### Requirement: Functionpipeline

The API SHALL support `openloreRun(options?: RunApiOptions): Promise<RunResult>` to run the pipeline init → analyze → generate. A completed run SHALL return `{ dryRun: false, init, analysis, generation, duration }`; a dry run SHALL return `{ dryRun: true, plan, generation, duration }`.

**Request:**

```json
{
  "force": "boolean",
  "reanalyze": "boolean",
  "reExtract": "boolean",
  "provider": "'anthropic' | 'openai' | 'openai-compat' | 'copilot' | 'gemini' | 'gemini-cli' | 'antigravity-cli' | 'claude-code' | 'codex-cli' | 'mistral-vibe' | 'cursor-agent'",
  "model": "string",
  "apiBase": "string",
  "sslVerify": "boolean",
  "openaiCompatBaseUrl": "string",
  "timeout": "number",
  "maxFiles": "number",
  "adr": "boolean",
  "dryRun": "boolean",
  "confirmGeneration": "(estimate) => boolean | Promise<boolean>",
  "rootPath": "string",
  "configPath": "string",
  "quiet": "boolean",
  "onProgress": "ProgressCallback"
}
```

**Response:**

```json
{
  "dryRun": "boolean",
  "init": "InitResult (completed run only)",
  "analysis": "AnalyzeResult (completed run only)",
  "plan": "{ init: boolean, analyze: boolean, generate: boolean } (dry run only)",
  "generation": "GenerateResult",
  "duration": "number"
}
```

#### Scenario: RunFullPipeline
- **GIVEN** Codebase
- **WHEN** `openloreRun()` is called
- **THEN** The init, analysis and generation results are returned

#### Scenario: DryRun
- **GIVEN** Codebase with `dryRun: true`
- **WHEN** `openloreRun()` is called
- **THEN** The result has `dryRun: true` and a `plan`, and nothing is written

### Requirement: Functioninsertionrole

The API SHALL support `function classifyRole(fanIn: number, fanOut: number, isHub: boolean, isEntryPoint: boolean): InsertionRole` to classifies the role of a node in the codebase based on its fan-in, fan-out, hub status, and entry point status.

**Request:**

```json
{
  "fanIn": "number",
  "fanOut": "number",
  "isHub": "boolean",
  "isEntryPoint": "boolean"
}
```

**Response:**

```json
{
  "role": "InsertionRole"
}
```

#### Scenario: ClassifyANodeAsAHub
- **GIVEN** A node with high fan-in and fan-out, and marked as a hub
- **WHEN** classifyRole is called
- **THEN** Returns the role as a hub

#### Scenario: ClassifyANodeAsAnEntryPoint
- **GIVEN** A node marked as an entry point
- **WHEN** classifyRole is called
- **THEN** Returns the role as an entry point

### Requirement: Functioninsertionstrategy

The API SHALL support `function deriveStrategy(role: InsertionRole): InsertionStrategy` to derives the insertion strategy based on the classified role of a node.

**Request:**

```json
{
  "role": "InsertionRole"
}
```

**Response:**

```json
{
  "strategy": "InsertionStrategy"
}
```

#### Scenario: DeriveStrategyForAHub
- **GIVEN** A node classified as a hub
- **WHEN** deriveStrategy is called
- **THEN** Returns the strategy for a hub

#### Scenario: DeriveStrategyForAnEntryPoint
- **GIVEN** A node classified as an entry point
- **WHEN** deriveStrategy is called
- **THEN** Returns the strategy for an entry point

### Requirement: Functioninsertionreason

The API SHALL support `function buildReason(name: string, role: InsertionRole, strategy: InsertionStrategy, fanIn: number, fanOut: number): unknown` to builds a reason for the insertion strategy based on the node's name, role, strategy, fan-in, and fan-out.

**Request:**

```json
{
  "name": "string",
  "role": "InsertionRole",
  "strategy": "InsertionStrategy",
  "fanIn": "number",
  "fanOut": "number"
}
```

**Response:**

```json
{
  "reason": "unknown"
}
```

#### Scenario: BuildReasonForAHub
- **GIVEN** A node classified as a hub with high fan-in and fan-out
- **WHEN** buildReason is called
- **THEN** Returns the reason for the hub strategy

#### Scenario: BuildReasonForAnEntryPoint
- **GIVEN** A node classified as an entry point
- **WHEN** buildReason is called
- **THEN** Returns the reason for the entry point strategy

### Requirement: Functioninsertionscore

The API SHALL support `function compositeScore(semanticRelevance: number, role: InsertionRole): number` to calculates a composite score based on semantic relevance and the role of the node.

**Request:**

```json
{
  "semanticRelevance": "number",
  "role": "InsertionRole"
}
```

**Response:**

```json
{
  "score": "number"
}
```

#### Scenario: CalculateCompositeScoreForAHub
- **GIVEN** A node with high semantic relevance and classified as a hub
- **WHEN** compositeScore is called
- **THEN** Returns a high composite score

#### Scenario: CalculateCompositeScoreForAnEntryPoint
- **GIVEN** A node with moderate semantic relevance and classified as an entry point
- **WHEN** compositeScore is called
- **THEN** Returns a moderate composite score

### Requirement: Functioncodesearch

The API SHALL support `function handleSearchCode(directory: string, query: string, limit: number = 10, language?: string, minFanIn?: number): unknown` to performs a semantic search for code in the specified directory based on the query.

**Request:**

```json
{
  "directory": "string",
  "query": "string",
  "limit": "number",
  "language": "string",
  "minFanIn": "number"
}
```

**Response:**

```json
{
  "results": "unknown"
}
```

#### Scenario: SearchForCodeInADirectory
- **GIVEN** A directory and a query
- **WHEN** handleSearchCode is called
- **THEN** Returns a list of code results matching the query

#### Scenario: SearchForCodeWithASpecificLanguage
- **GIVEN** A directory, a query, and a specific language
- **WHEN** handleSearchCode is called
- **THEN** Returns a list of code results matching the query and language

### Requirement: Functioninsertionpoint

The API SHALL support `function handleSuggestInsertionPoints(directory: string, description: string, limit: number = 5, language?: string): unknown` to suggests the best places in the codebase to implement a new feature based on the description.

**Request:**

```json
{
  "directory": "string",
  "description": "string",
  "limit": "number",
  "language": "string"
}
```

**Response:**

```json
{
  "insertionPoints": "unknown"
}
```

#### Scenario: SuggestInsertionPointsForANewFeature
- **GIVEN** A directory and a description of the new feature
- **WHEN** handleSuggestInsertionPoints is called
- **THEN** Returns a list of suggested insertion points

#### Scenario: SuggestInsertionPointsWithASpecificLanguage
- **GIVEN** A directory, a description of the new feature, and a specific language
- **WHEN** handleSuggestInsertionPoints is called
- **THEN** Returns a list of suggested insertion points in the specified language

### Requirement: Functionspeccontent

The API SHALL support `function handleGetSpec(directory: string, domain: string): unknown` to returns the full content of a spec domain's spec.md plus its mapping entries.

**Request:**

```json
{
  "directory": "string",
  "domain": "string"
}
```

**Response:**

```json
{
  "specContent": "unknown"
}
```

#### Scenario: GetSpecContentForADomain
- **GIVEN** A directory and a domain name
- **WHEN** handleGetSpec is called
- **THEN** Returns the full content of the spec.md and its mapping entries

### Requirement: Functionspecdomain

The API SHALL support `function handleListSpecDomains(directory: string): Promise<unknown>` to lists all spec domains available in the project.

**Request:**

```json
{
  "directory": "string"
}
```

**Response:**

```json
{
  "specDomains": "unknown"
}
```

#### Scenario: ListAllSpecDomainsInAProject
- **GIVEN** A directory
- **WHEN** handleListSpecDomains is called
- **THEN** Returns a list of all spec domains available in the project

### Requirement: Functionspecsearch

The API SHALL support `function handleSearchSpecs(directory: string, query: string, limit: number = 10, domain?: string, section?: string): unknown` to performs a semantic search over the spec index built by 'openlore analyze --embed'.

**Request:**

```json
{
  "directory": "string",
  "query": "string",
  "limit": "number",
  "domain": "string",
  "section": "string"
}
```

**Response:**

```json
{
  "searchResults": "unknown"
}
```

#### Scenario: SearchSpecsInADirectory
- **GIVEN** A directory and a query
- **WHEN** handleSearchSpecs is called
- **THEN** Returns a list of search results matching the query

#### Scenario: SearchSpecsInASpecificDomainAndSection
- **GIVEN** A directory, a query, a specific domain, and a specific section
- **WHEN** handleSearchSpecs is called
- **THEN** Returns a list of search results matching the query, domain, and section

### Requirement: Detectgitrepositoryproject

The API SHALL support `detectGitRepository detectGitRepository(rootPath: string): Promise<boolean>` to detect if the directory is a git repository

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "result": "boolean"
}
```

#### Scenario: DetectGitRepository
- **GIVEN** A directory path
- **WHEN** The function is called
- **THEN** Returns true if .git directory exists, false otherwise

### Requirement: Detectprojecttypeproject

The API SHALL support `detectProjectType detectProjectType(rootPath: string): Promise<ProjectDetectionResult>` to detect the project type based on manifest files

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "projectType": "string",
  "manifestFile": "string | null",
  "hasGit": "boolean",
  "confidence": "'high' | 'medium' | 'low'"
}
```

#### Scenario: DetectProjectType
- **GIVEN** A directory path
- **WHEN** The function is called
- **THEN** Returns the detected project type, manifest file, git status, and confidence level

### Requirement: Getprojecttypenameproject

The API SHALL support `getProjectTypeName getProjectTypeName(type: ProjectType): string` to get a human-readable project type name

**Request:**

```json
{
  "type": "ProjectType"
}
```

**Response:**

```json
{
  "name": "string"
}
```

#### Scenario: GetProjectTypeName
- **GIVEN** A project type
- **WHEN** The function is called
- **THEN** Returns the human-readable name of the project type

### Requirement: Readpackagejsonproject

The API SHALL support `readPackageJson readPackageJson(rootPath: string): Promise<Record<string, unknown> | null>` to read and parse package.json if it exists

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "packageJson": "Record<string, unknown> | null"
}
```

#### Scenario: ReadPackage.json
- **GIVEN** A directory path
- **WHEN** The function is called
- **THEN** Returns the parsed package.json content if it exists, null otherwise

### Requirement: Classmcpwatcher

The API SHALL support `Class McpWatcher` to watches source files for changes and incrementally updates signatures in llm-context.json and vector index.

#### Scenario: StartWatching
- **GIVEN** A valid project root path
- **WHEN** McpWatcher.start() is called
- **THEN** The watcher starts monitoring the project directory for changes

#### Scenario: StopWatching
- **GIVEN** An active McpWatcher instance
- **WHEN** McpWatcher.stop() is called
- **THEN** The watcher stops monitoring the project directory

#### Scenario: HandleFileChange
- **GIVEN** A source file is modified
- **WHEN** The watcher detects the change
- **THEN** The watcher re-indexes the file and updates llm-context.json
- **AND** If embedding is enabled and an embedding server is reachable, the vector index is updated

### Requirement: Functionproviderconfig

The API SHALL support `Function resolveProviderConfig(directory: string)` to resolve the active LLM provider: an explicit `generation.provider` in the project config wins; otherwise the first present environment key in the order Gemini (`GEMINI_API_KEY`), Anthropic (`ANTHROPIC_API_KEY`) selects the provider; otherwise it falls back to an OpenAI-compatible endpoint (`OPENAI_COMPAT_BASE_URL`, else the OpenAI API with `OPENAI_API_KEY`).

**Request:**

```json
{
  "directory": "string"
}
```

**Response:**

```json
{
  "kind": "string",
  "baseUrl": "string",
  "apiKey": "string",
  "model": "string"
}
```

#### Scenario: ResolveGeminiProvider
- **GIVEN** GEMINI_API_KEY is set in environment variables
- **WHEN** resolveProviderConfig is called
- **THEN** Returns a ProviderConfig with kind 'gemini', baseUrl, apiKey, and model

#### Scenario: ResolveAnthropicProvider
- **GIVEN** ANTHROPIC_API_KEY is set in environment variables
- **WHEN** resolveProviderConfig is called
- **THEN** Returns a ProviderConfig with kind 'anthropic', baseUrl, apiKey, and model

#### Scenario: ResolveOpenaiCompatibleProvider
- **GIVEN** OPENAI_COMPAT_BASE_URL and OPENAI_COMPAT_API_KEY are set in environment variables
- **WHEN** resolveProviderConfig is called
- **THEN** Returns a ProviderConfig with kind 'openai-compat', baseUrl, apiKey, and model

#### Scenario: ExplicitConfigProviderWins
- **GIVEN** The config sets `generation.provider: anthropic` and `GEMINI_API_KEY` is set
- **WHEN** resolveProviderConfig is called
- **THEN** Returns a ProviderConfig with kind 'anthropic'

### Requirement: CliCommandspecification

The API SHALL support `CLI Command openlore verify` to [partial spec — file too large to fully analyze (2 parts)] verify generated specs against actual source code to ensure accuracy.

**Request:**

```json
{
  "samples": "number",
  "threshold": "number",
  "files": "string[]",
  "domains": "string[]",
  "verbose": "boolean",
  "json": "boolean"
}
```

**Response:**

```json
{
  "results": "VerificationResult[]",
  "recommendation": "string",
  "confidenceScore": "number"
}
```

#### Scenario: BasicVerification
- **GIVEN** Generated specs exist and LLM API is configured
- **WHEN** openlore verify is run with default options
- **THEN** Verification report is generated with confidence score and recommendations
- **AND** Individual file verification results are shown with their scores

#### Scenario: DomainSpecificVerification
- **GIVEN** Multiple domains are defined in the codebase
- **WHEN** openlore verify --domains user,order is run
- **THEN** Only files from user and order domains are verified

#### Scenario: JsonOutput
- **GIVEN** Generated specs exist
- **WHEN** openlore verify --json is run
- **THEN** Verification results are output as JSON

### Requirement: Getspecrequirement

The API SHALL support `openloreGetSpecRequirements(options?: BaseOptions): Promise<{ generatedAt?: string; requirements: Record<string, SpecRequirement> }>` to read the spec requirements referenced in `mapping.json`.

**Request:**

```json
{
  "rootPath": "string (optional)"
}
```

**Response:**

```json
{
  "generatedAt": "string (optional)",
  "requirements": {
    "type": "object",
    "properties": {
      "requirementKey": {
        "type": "object",
        "properties": {
          "title": "string",
          "body": "string",
          "specFile": "string (optional)",
          "domain": "string (optional)",
          "service": "string (optional)"
        }
      }
    }
  }
}
```

#### Scenario: RetrieveSpecRequirements
- **GIVEN** A valid mapping.json file exists
- **WHEN** `openloreGetSpecRequirements` is called
- **THEN** It returns the requirements keyed by requirement

#### Scenario: HandleMissingMapping.json
- **GIVEN** No mapping.json file exists
- **WHEN** `openloreGetSpecRequirements` is called
- **THEN** It returns an empty `requirements` object and does not throw

### Requirement: CliCommandcodebaseAnalysis

The API SHALL support `CLI Command openlore analyze` to [partial spec — file too large to fully analyze (3 parts)] run static analysis on the codebase without llm involvement to output repository map, dependency graph, and file significance scores.

**Request:**

```json
{
  "output": "string",
  "maxFiles": "number",
  "include": "string[]",
  "exclude": "string[]",
  "force": "boolean",
  "embed": "boolean",
  "reindexSpecs": "boolean"
}
```

**Response:**

```json
{
  "repoStructure": "object",
  "dependencyGraph": "object",
  "llmContext": "object",
  "refactorPriorities": "object",
  "duplicates": "object",
  "architectureMd": "string",
  "codebaseMd": "string"
}
```

#### Scenario: BasicAnalysis
- **GIVEN** A codebase with a openlore configuration
- **WHEN** The command 'openlore analyze' is executed
- **THEN** The analysis results are written to the default output directory
- **AND** Repository structure is analyzed
- **AND** Dependency graph is generated
- **AND** File significance scores are calculated

#### Scenario: CustomOutputDirectory
- **GIVEN** A codebase with a openlore configuration
- **WHEN** The command 'openlore analyze --output ./custom-analysis' is executed
- **THEN** The analysis results are written to the specified custom directory
- **AND** Repository structure is analyzed
- **AND** Dependency graph is generated
- **AND** File significance scores are calculated

#### Scenario: ReindexSpecs
- **GIVEN** A codebase with existing analysis and openlore configuration
- **WHEN** The command 'openlore analyze --reindex-specs' is executed
- **THEN** Only the OpenSpec specs are re-indexed into the vector index
- **AND** Full codebase analysis is skipped
- **AND** Vector index is updated with the latest specs

### Requirement: Functionvectorindex

The API SHALL support `Function runEmbedStep` to [partial spec — file too large to fully analyze (3 parts)] builds a semantic vector index for the codebase without involving llm.

**Request:**

```json
{
  "rootPath": "string",
  "outputPath": "string",
  "openloreConfig": "OpenLoreConfig | null",
  "force": "boolean",
  "llmContext": "LLMContext | null"
}
```

**Response:**

```json
{
  "status": "string",
  "message": "string",
  "vectorIndexPath": "string"
}
```

#### Scenario: BuildVectorIndexWithExistingLlmContext
- **GIVEN** Valid rootPath, outputPath, and llmContext
- **WHEN** runEmbedStep is called
- **THEN** Vector index is built successfully
- **AND** Function index is built with the provided LLM context
- **AND** Spec indexing is attempted

#### Scenario: BuildVectorIndexWithoutLlmContext
- **GIVEN** Valid rootPath and outputPath, but no llmContext
- **WHEN** runEmbedStep is called
- **THEN** Vector index is built using cached LLM context
- **AND** If cached LLM context is not available, the function exits early
- **AND** Spec indexing is attempted

#### Scenario: BuildVectorIndexWithEmbeddingServiceFromEnvironment
- **GIVEN** Valid rootPath, outputPath, and llmContext, with embedding service configured in environment
- **WHEN** runEmbedStep is called
- **THEN** Vector index is built using the embedding service from environment
- **AND** Function index is built with the provided LLM context
- **AND** Spec indexing is attempted

#### Scenario: BuildVectorIndexWithEmbeddingServiceFromConfig
- **GIVEN** Valid rootPath, outputPath, and llmContext, with embedding service configured in openloreConfig
- **WHEN** runEmbedStep is called
- **THEN** Vector index is built using the embedding service from config
- **AND** Function index is built with the provided LLM context
- **AND** Spec indexing is attempted

#### Scenario: BuildVectorIndexWithNoEmbeddingService
- **GIVEN** Valid rootPath, outputPath, and llmContext, with no embedding service configured
- **WHEN** runEmbedStep is called
- **THEN** Vector index build fails with an error message
- **AND** Function index is not built
- **AND** Spec indexing is not attempted

### Requirement: Functionnode.jsVersion

The API SHALL support `Function checkNodeVersion` to [partial spec — file too large to fully analyze (2 parts)] check the node.js version against the minimum required version.

**Response:**

```json
{
  "name": "string",
  "status": "string",
  "detail": "string",
  "fix": "string (optional)"
}
```

#### Scenario: NodeVersionCheck
- **GIVEN** Node.js version is at least the minimum required version
- **WHEN** checkNodeVersion is called
- **THEN** Returns status 'ok' with the current Node.js version

#### Scenario: NodeVersionCheck
- **GIVEN** Node.js version is below the minimum required version
- **WHEN** checkNodeVersion is called
- **THEN** Returns status 'fail' with the current Node.js version and a fix suggestion

### Requirement: FunctiongitRepository

The API SHALL support `Function checkGit` to [partial spec — file too large to fully analyze (2 parts)] check if the project is a git repository and if git is available.

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "name": "string",
  "status": "string",
  "detail": "string",
  "fix": "string (optional)"
}
```

#### Scenario: GitCheck
- **GIVEN** The project is a Git repository and Git is available
- **WHEN** checkGit is called
- **THEN** Returns status 'ok' with a message indicating Git repository detected

#### Scenario: GitCheck
- **GIVEN** The project is not a Git repository
- **WHEN** checkGit is called
- **THEN** Returns status 'warn' with a message indicating no .git directory found and a fix suggestion

#### Scenario: GitCheck
- **GIVEN** The project is a Git repository but Git is not available
- **WHEN** checkGit is called
- **THEN** Returns status 'warn' with a message indicating .git found but git binary not on PATH and a fix
suggestion

### Requirement: FunctionopenloreConfiguration

The API SHALL support `Function checkConfig` to [partial spec — file too large to fully analyze (2 parts)] check if the openlore configuration file exists and is valid.

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "name": "string",
  "status": "string",
  "detail": "string",
  "fix": "string (optional)"
}
```

#### Scenario: ConfigCheck
- **GIVEN** The openlore configuration file exists and is valid
- **WHEN** checkConfig is called
- **THEN** Returns status 'ok' with a message indicating the configuration file exists and the project type

#### Scenario: ConfigCheck
- **GIVEN** The openlore configuration file exists but is invalid
- **WHEN** checkConfig is called
- **THEN** Returns status 'fail' with a message indicating the configuration file could not be parsed and a fix
suggestion

#### Scenario: ConfigCheck
- **GIVEN** The openlore configuration file does not exist
- **WHEN** checkConfig is called
- **THEN** Returns status 'warn' with a message indicating the configuration file not found and a fix
suggestion

### Requirement: FunctionanalysisArtifacts

The API SHALL support `Function checkAnalysis` to [partial spec — file too large to fully analyze (2 parts)] check if the analysis artifacts exist and are not stale.

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "name": "string",
  "status": "string",
  "detail": "string",
  "fix": "string (optional)"
}
```

#### Scenario: AnalysisCheck
- **GIVEN** The analysis artifacts exist and are not stale
- **WHEN** checkAnalysis is called
- **THEN** Returns status 'ok' with a message indicating the analysis artifacts exist and are fresh

#### Scenario: AnalysisCheck
- **GIVEN** The analysis artifacts exist but are stale
- **WHEN** checkAnalysis is called
- **THEN** Returns status 'warn' with a message indicating the analysis artifacts are stale and a fix
suggestion

#### Scenario: AnalysisCheck
- **GIVEN** The analysis artifacts do not exist
- **WHEN** checkAnalysis is called
- **THEN** Returns status 'warn' with a message indicating no analysis found and a fix suggestion

### Requirement: FunctionopenspecDirectory

The API SHALL support `Function checkOpenSpecDir` to [partial spec — file too large to fully analyze (2 parts)] check if the openspec directory exists.

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "name": "string",
  "status": "string",
  "detail": "string",
  "fix": "string (optional)"
}
```

#### Scenario: OpenspecDirectoryCheck
- **GIVEN** The OpenSpec directory exists
- **WHEN** checkOpenSpecDir is called
- **THEN** Returns status 'ok' with a message indicating the OpenSpec directory exists

#### Scenario: OpenspecDirectoryCheck
- **GIVEN** The OpenSpec directory does not exist
- **WHEN** checkOpenSpecDir is called
- **THEN** Returns status 'warn' with a message indicating the OpenSpec directory not found and a fix
suggestion

### Requirement: FunctiondiskSpace

The API SHALL support `Function checkDiskSpace` to [partial spec — file too large to fully analyze (2 parts)] check the available disk space.

**Request:**

```json
{
  "rootPath": "string"
}
```

**Response:**

```json
{
  "name": "string",
  "status": "string",
  "detail": "string",
  "fix": "string (optional)"
}
```

#### Scenario: DiskSpaceCheck
- **GIVEN** Available disk space is sufficient
- **WHEN** checkDiskSpace is called
- **THEN** Returns status 'ok' with a message indicating the available disk space

#### Scenario: DiskSpaceCheck
- **GIVEN** Available disk space is low
- **WHEN** checkDiskSpace is called
- **THEN** Returns status 'warn' with a message indicating the available disk space is low and a fix suggestion

#### Scenario: DiskSpaceCheck
- **GIVEN** Available disk space is critically low
- **WHEN** checkDiskSpace is called
- **THEN** Returns status 'fail' with a message indicating the available disk space is critically low and a fix
suggestion

#### Scenario: DiskSpaceCheck
- **GIVEN** df command is not available
- **WHEN** checkDiskSpace is called
- **THEN** Returns status 'ok' with a message indicating the check was skipped

### Requirement: CliCommandenvironment

The API SHALL support `CLI Command openlore doctor` to [partial spec — file too large to fully analyze (2 parts)] check your environment and configuration for common issues

#### Scenario: RunAllChecks
- **GIVEN** User has openlore installed
- **WHEN** User runs 'openlore doctor'
- **THEN** All checks are performed and results are displayed
- **AND** Node.js version is checked
- **AND** Git repository is detected
- **AND** openlore configuration is checked
- **AND** Analysis artifacts freshness is checked
- **AND** OpenSpec directory presence is checked
- **AND** LLM provider configuration is checked
- **AND** Available disk space is checked

#### Scenario: OutputResultsAsJson
- **GIVEN** User has openlore installed
- **WHEN** User runs 'openlore doctor --json'
- **THEN** All checks are performed and results are displayed as JSON

### Requirement: Functionanalysisdata

The API SHALL support `Function loadAnalysis(analysisPath: string)` to [partial spec — file too large to fully analyze (2 parts)] load analysis data from disk

**Request:**

```json
{
  "analysisPath": "string"
}
```

**Response:**

```json
{
  "repoStructure": "RepoStructure",
  "llmContext": "LLMContext",
  "depGraph": "DependencyGraphResult",
  "age": "number",
  "timestamp": "string"
}
```

#### Scenario: LoadAnalysisData
- **GIVEN** Valid analysis path
- **WHEN** Function is called
- **THEN** Returns analysis data including repo structure, LLM context, dependency graph, age, and timestamp
- **AND** If analysis path is invalid, returns null

### Requirement: Functionuserconfirmation

The API SHALL support `Function promptConfirmation(message: string, autoYes: boolean)` to [partial spec — file too large to fully analyze (2 parts)] prompt user for confirmation

**Request:**

```json
{
  "message": "string",
  "autoYes": "boolean"
}
```

**Response:**

```json
{
  "confirmation": "boolean"
}
```

#### Scenario: PromptUserForConfirmation
- **GIVEN** Message and autoYes flag
- **WHEN** Function is called
- **THEN** Returns true if autoYes is true or user confirms
- **AND** Returns false if autoYes is false and user does not confirm

### Requirement: Functionllmservice

The API SHALL support `Function verifyApiConnectivity(llm: LLMService)` to [partial spec — file too large to fully analyze (2 parts)] verify llm api connectivity

**Request:**

```json
{
  "llm": "LLMService"
}
```

**Response:**

```json
{
  "success": "boolean"
}
```

#### Scenario: VerifyLlmApiConnectivity
- **GIVEN** LLM service instance
- **WHEN** Function is called
- **THEN** Returns true if API connectivity is verified
- **AND** Returns false if API connectivity verification fails

### Requirement: CliCommandopenspec

The API SHALL support `CLI Command openlore generate` to [partial spec — file too large to fully analyze (2 parts)] generate openspec specification files from analysis results using llm. outputs to openspec/specs/ directory in standard openspec format.

**Request:**

```json
{
  "analysis": "string (path to existing analysis)",
  "model": "string (LLM model to use for generation)",
  "dryRun": "boolean (show what would be generated without writing files)",
  "domains": "string[] (only generate specific domains)",
  "reanalyze": "boolean (force fresh analysis even if recent exists)",
  "merge": "boolean (use merge strategy for existing specs)",
  "noOverwrite": "boolean (skip any existing spec files)",
  "yes": "boolean (skip confirmation prompts)",
  "outputDir": "string (override openspec output location)",
  "adr": "boolean (generate Architecture Decision Records alongside specs)",
  "adrOnly": "boolean (only generate ADRs)",
  "force": "boolean (force regeneration from scratch, ignoring any cached stage results)"
}
```

**Response:**

```json
{
  "filesWritten": "string[] (list of files written)",
  "filesMerged": "string[] (list of files merged)",
  "filesSkipped": "string[] (list of files skipped)",
  "filesBackedUp": "string[] (list of files backed up)",
  "configUpdated": "boolean (whether config.yaml was updated)",
  "warnings": "string[] (list of warnings)",
  "validationErrors": "string[] (list of validation errors)",
  "nextSteps": "string[] (list of next steps)",
  "totalTime": "string (total time taken)",
  "reportPath": "string (path to the generation report)"
}
```

#### Scenario: GenerateSpecsWithDefaultSettings
- **GIVEN** A project with existing analysis and LLM API key configured
- **WHEN** openlore generate is executed
- **THEN** OpenSpec files are generated in the openspec/specs/ directory
- **AND** The command shows a summary of the generated files
- **AND** The command suggests next steps

#### Scenario: DryRunGeneration
- **GIVEN** A project with existing analysis and LLM API key configured
- **WHEN** openlore generate --dry-run is executed
- **THEN** The command shows what would be generated without writing files
- **AND** The command lists the domains to be generated
- **AND** The command shows the output paths for the specs

#### Scenario: GenerateSpecsForSpecificDomains
- **GIVEN** A project with existing analysis and LLM API key configured
- **WHEN** openlore generate --domains auth,api,database is executed
- **THEN** OpenSpec files are generated only for the specified domains
- **AND** The command shows a summary of the generated files
- **AND** The command suggests next steps

#### Scenario: MergeWithExistingSpecs
- **GIVEN** A project with existing analysis, LLM API key configured, and existing OpenSpec files
- **WHEN** openlore generate --merge is executed
- **THEN** The command merges the generated specs with the existing ones
- **AND** The command shows a summary of the merged files
- **AND** The command suggests next steps

#### Scenario: SkipExistingSpecFiles
- **GIVEN** A project with existing analysis, LLM API key configured, and existing OpenSpec files
- **WHEN** openlore generate --no-overwrite is executed
- **THEN** The command skips any existing spec files and only generates new ones
- **AND** The command shows a summary of the generated files
- **AND** The command suggests next steps

#### Scenario: GenerateAdrsAlongsideSpecs
- **GIVEN** A project with existing analysis and LLM API key configured
- **WHEN** openlore generate --adr is executed
- **THEN** The command generates OpenSpec files and Architecture Decision Records
- **AND** The command shows a summary of the generated files and ADRs
- **AND** The command suggests next steps

#### Scenario: OnlyGenerateAdrs
- **GIVEN** A project with existing analysis and LLM API key configured
- **WHEN** openlore generate --adr-only is executed
- **THEN** The command only generates Architecture Decision Records
- **AND** The command shows a summary of the generated ADRs
- **AND** The command suggests next steps

#### Scenario: ForceRegenerationFromScratch
- **GIVEN** A project with existing analysis and LLM API key configured
- **WHEN** openlore generate --force is executed
- **THEN** The command forces full regeneration from scratch, ignoring any cached stage results
- **AND** The command shows a summary of the generated files
- **AND** The command suggests next steps

### Requirement: CliCommandspecificationGenerationPipeline

The API SHALL support `CLI Command openlore run` to [partial spec — file too large to fully analyze (2 parts)] run the full openlore pipeline (init → analyze → generate)

**Request:**

```json
{
  "force": "boolean",
  "reanalyze": "boolean",
  "model": "string",
  "dryRun": "boolean",
  "yes": "boolean",
  "maxFiles": "number",
  "adr": "boolean"
}
```

**Response:**

```json
{
  "status": "string",
  "message": "string",
  "metadata": {
    "version": "string",
    "timestamp": "string",
    "duration": "number",
    "steps": {
      "init": {
        "status": "string",
        "reason": "string"
      },
      "analyze": {
        "status": "string",
        "reason": "string",
        "filesAnalyzed": "number"
      },
      "generate": {
        "status": "string",
        "specsGenerated": "number"
      }
    },
    "result": "string",
    "error": "string"
  }
}
```

#### Scenario: FullPipelineExecution
- **GIVEN** A project directory with code to analyze
- **WHEN** openlore run is executed
- **THEN** The pipeline completes successfully with generated specifications
- **AND** Initialization step creates configuration if needed
- **AND** Analysis step processes codebase and builds artifacts
- **AND** Generation step produces OpenSpec specifications

#### Scenario: DryRun
- **GIVEN** A project directory with code to analyze
- **WHEN** openlore run --dry-run is executed
- **THEN** The pipeline shows what would be done without making changes
- **AND** No files are modified
- **AND** Estimated cost is displayed
- **AND** Detailed preview of generation steps is shown

#### Scenario: ForceReinitialization
- **GIVEN** An existing openlore configuration
- **WHEN** openlore run --force is executed
- **THEN** The pipeline reinitializes the configuration
- **AND** Existing configuration is overwritten
- **AND** New analysis is performed
- **AND** Fresh specifications are generated

### Requirement: FunctionerrorHandling

The API SHALL support `Function sanitizeErrorMessage(msg: string): string` to sanitizes error messages to remove sensitive information.

#### Scenario: SanitizeErrorMessage
- **GIVEN** An error message containing sensitive information
- **WHEN** The sanitizeErrorMessage function is called
- **THEN** The error message is sanitized and returned

### Requirement: FunctionfileSystem

The API SHALL support `Function safePath(rootPath: string, userPath: string): string | null` to ensures a user-provided path is safe and within the root path.

#### Scenario: ValidateSafePath
- **GIVEN** A root path and a user-provided path
- **WHEN** The safePath function is called
- **THEN** The function returns the resolved path if it is safe, otherwise null

### Requirement: CommandcliCommand

The API SHALL support `Command viewCommand` to configures and runs the view command for the cli application.

#### Scenario: RunViewCommand
- **GIVEN** A CLI command line with the 'view' command
- **WHEN** The viewCommand is executed
- **THEN** The server is configured and the view command is processed

### Requirement: CliCommandprojectConfiguration

The API SHALL support `CLI Command openlore init` to initialize openlore in the current project by detecting project type, creating configuration, and preparing for analysis.

**Request:**

```json
{
  "options": {
    "force": "boolean",
    "openspec-path": "string"
  }
}
```

**Response:**

```json
{
  "status": "string",
  "configPath": "string",
  "openspecPath": "string",
  "projectType": "string"
}
```

#### Scenario: InitializeWithDefaults
- **GIVEN** Current directory is a valid project root
- **WHEN** openlore init is executed
- **THEN** Creates .openlore/config.json and openspec/ directory structure
- **AND** Detects project type
- **AND** Updates .gitignore if needed
- **AND** Outputs initialization summary

#### Scenario: OverwriteExistingConfig
- **GIVEN** Existing .openlore/config.json exists
- **WHEN** openlore init --force is executed
- **THEN** Overwrites existing configuration
- **AND** Preserves existing OpenSpec setup if present
- **AND** Updates .gitignore if needed

#### Scenario: CustomOpenspecPath
- **GIVEN** Current directory is a valid project root
- **WHEN** openlore init --openspec-path ./docs/specs is executed
- **THEN** Creates configuration with custom OpenSpec path
- **AND** Creates directory structure at specified path
- **AND** Updates configuration accordingly

### Requirement: FunctionSeverityLabel

The API SHALL support `Function severityLabel(severity: DriftSeverity): string` to [partial spec — file too large to fully analyze (2 parts)] converts a driftseverity enum value to a human-readable label.

**Request:**

```json
{
  "severity": "DriftSeverity"
}
```

**Response:**

```json
{
  "label": "string"
}
```

#### Scenario: ConvertErrorSeverity
- **GIVEN** A DriftSeverity value of 'error'
- **WHEN** The function is called with 'error'
- **THEN** Returns the string 'ERROR'

#### Scenario: ConvertWarningSeverity
- **GIVEN** A DriftSeverity value of 'warning'
- **WHEN** The function is called with 'warning'
- **THEN** Returns the string 'WARNING'

#### Scenario: ConvertInfoSeverity
- **GIVEN** A DriftSeverity value of 'info'
- **WHEN** The function is called with 'info'
- **THEN** Returns the string 'INFO'

### Requirement: FunctionSeverityIcon

The API SHALL support `Function severityIcon(severity: DriftSeverity): string` to [partial spec — file too large to fully analyze (2 parts)] converts a driftseverity enum value to a corresponding icon.

**Request:**

```json
{
  "severity": "DriftSeverity"
}
```

**Response:**

```json
{
  "icon": "string"
}
```

#### Scenario: GetErrorIcon
- **GIVEN** A DriftSeverity value of 'error'
- **WHEN** The function is called with 'error'
- **THEN** Returns the string '✗'

#### Scenario: GetWarningIcon
- **GIVEN** A DriftSeverity value of 'warning'
- **WHEN** The function is called with 'warning'
- **THEN** Returns the string '⚠'

#### Scenario: GetInfoIcon
- **GIVEN** A DriftSeverity value of 'info'
- **WHEN** The function is called with 'info'
- **THEN** Returns the string '→'

### Requirement: FunctionKindLabel

The API SHALL support `Function kindLabel(kind: string): string` to [partial spec — file too large to fully analyze (2 parts)] converts a drift issue kind to a human-readable label.

**Request:**

```json
{
  "kind": "string"
}
```

**Response:**

```json
{
  "label": "string"
}
```

#### Scenario: ConvertGapKind
- **GIVEN** A kind value of 'gap'
- **WHEN** The function is called with 'gap'
- **THEN** Returns the string 'gap'

#### Scenario: ConvertStaleKind
- **GIVEN** A kind value of 'stale'
- **WHEN** The function is called with 'stale'
- **THEN** Returns the string 'stale'

#### Scenario: ConvertUncoveredKind
- **GIVEN** A kind value of 'uncovered'
- **WHEN** The function is called with 'uncovered'
- **THEN** Returns the string 'uncovered'

#### Scenario: ConvertOrphanedSpecKind
- **GIVEN** A kind value of 'orphaned-spec'
- **WHEN** The function is called with 'orphaned-spec'
- **THEN** Returns the string 'orphaned'

#### Scenario: ConvertAdrGapKind
- **GIVEN** A kind value of 'adr-gap'
- **WHEN** The function is called with 'adr-gap'
- **THEN** Returns the string 'adr-gap'

#### Scenario: ConvertAdrOrphanedKind
- **GIVEN** A kind value of 'adr-orphaned'
- **WHEN** The function is called with 'adr-orphaned'
- **THEN** Returns the string 'adr-orphaned'

#### Scenario: ConvertUnknownKind
- **GIVEN** An unknown kind value
- **WHEN** The function is called with an unknown kind
- **THEN** Returns the kind value as-is

### Requirement: FunctionDisplayIssue

The API SHALL support `Function displayIssue(issue: DriftIssue, verbose: boolean): void` to [partial spec — file too large to fully analyze (2 parts)] displays a drift issue in the console.

**Request:**

```json
{
  "issue": "DriftIssue",
  "verbose": "boolean"
}
```

#### Scenario: DisplayErrorIssue
- **GIVEN** A DriftIssue with severity 'error'
- **WHEN** The function is called with the issue and verbose=false
- **THEN** Displays the issue with error icon and label, including the message

#### Scenario: DisplayWarningIssueVerbosely
- **GIVEN** A DriftIssue with severity 'warning'
- **WHEN** The function is called with the issue and verbose=true
- **THEN** Displays the issue with warning icon and label, including the message

#### Scenario: DisplayInfoIssue
- **GIVEN** A DriftIssue with severity 'info'
- **WHEN** The function is called with the issue and verbose=false
- **THEN** Displays the issue with info icon and label, excluding the message

### Requirement: Functiondriftresult

The API SHALL support `Function displaySummary(result: DriftResult): void` to [partial spec — file too large to fully analyze (2 parts)] displays a summary of drift issues in the console.

**Request:**

```json
{
  "result": "DriftResult"
}
```

#### Scenario: DisplaySummaryWithGaps
- **GIVEN** A DriftResult with gaps in the summary
- **WHEN** The function is called with the result
- **THEN** Displays the summary with the number of gaps

#### Scenario: DisplaySummaryWithStaleIssues
- **GIVEN** A DriftResult with stale issues in the summary
- **WHEN** The function is called with the result
- **THEN** Displays the summary with the number of stale issues

#### Scenario: DisplaySummaryWithNoIssues
- **GIVEN** A DriftResult with no issues in the summary
- **WHEN** The function is called with the result
- **THEN** Displays 'No issues found' in the summary

### Requirement: FunctionInstallPreCommitHook

The API SHALL support `Function installPreCommitHook(rootPath: string): Promise<void>` to [partial spec — file too large to fully analyze (2 parts)] installs a pre-commit hook to check for spec drift.

**Request:**

```json
{
  "rootPath": "string"
}
```

#### Scenario: InstallHookInAGitRepository
- **GIVEN** A rootPath pointing to a git repository
- **WHEN** The function is called with the rootPath
- **THEN** Installs the pre-commit hook and displays a success message

#### Scenario: InstallHookInANonGitRepository
- **GIVEN** A rootPath not pointing to a git repository
- **WHEN** The function is called with the rootPath
- **THEN** Displays an error message and exits with code 1

#### Scenario: AppendToExistingHook
- **GIVEN** A rootPath with an existing pre-commit hook
- **WHEN** The function is called with the rootPath
- **THEN** Appends the openlore drift check to the existing hook

### Requirement: FunctionUninstallPreCommitHook

The API SHALL support `Function uninstallPreCommitHook(rootPath: string): Promise<void>` to [partial spec — file too large to fully analyze (2 parts)] uninstalls the openlore drift check from the pre-commit hook.

**Request:**

```json
{
  "rootPath": "string"
}
```

#### Scenario: UninstallFromExistingHook
- **GIVEN** A rootPath with a pre-commit hook containing openlore drift check
- **WHEN** The function is called with the rootPath
- **THEN** Removes the openlore drift check from the hook and displays a success message

#### Scenario: UninstallFromNonExistentHook
- **GIVEN** A rootPath without a pre-commit hook
- **WHEN** The function is called with the rootPath
- **THEN** Displays a warning message

#### Scenario: DeleteEmptyHookFile
- **GIVEN** A rootPath with a pre-commit hook that only contains openlore drift check
- **WHEN** The function is called with the rootPath
- **THEN** Deletes the hook file and displays a success message

### Requirement: CliCommandspecdrift

The API SHALL support `CLI Command openlore drift` to [partial spec — file too large to fully analyze (2 parts)] detect spec drift: find code changes not reflected in specs

**Response:**

```json
{
  "timestamp": "string",
  "baseRef": "string",
  "totalChangedFiles": "number",
  "specRelevantFiles": "number",
  "issues": "DriftIssue[]",
  "summary": {
    "gaps": "number",
    "stale": "number",
    "uncovered": "number",
    "orphanedSpecs": "number",
    "adrGaps": "number",
    "adrOrphaned": "number",
    "total": "number"
  },
  "hasDrift": "boolean",
  "duration": "number",
  "mode": "string"
}
```

#### Scenario: DetectDriftAgainstMainBranch
- **GIVEN** A git repository with code changes
- **WHEN** openlore drift is executed
- **THEN** A report of spec drift issues is generated

#### Scenario: CompareAgainstDevelopBranch
- **GIVEN** A git repository with code changes
- **WHEN** openlore drift --base develop is executed
- **THEN** A report of spec drift issues is generated

#### Scenario: OutputJsonForCiIntegration
- **GIVEN** A git repository with code changes
- **WHEN** openlore drift --json is executed
- **THEN** A JSON report of spec drift issues is output

#### Scenario: OnlyFailOnErrorLevelDrift
- **GIVEN** A git repository with code changes
- **WHEN** openlore drift --fail-on error is executed
- **THEN** The command exits with a non-zero status only if error-level drift is detected

#### Scenario: UseLlmForSemanticAnalysis
- **GIVEN** A git repository with code changes and LLM API key configured
- **WHEN** openlore drift --use-llm is executed
- **THEN** A report of spec drift issues with semantic analysis is generated

#### Scenario: InstallAsPreCommitHook
- **GIVEN** A git repository
- **WHEN** openlore drift --install-hook is executed
- **THEN** A pre-commit hook is installed for drift detection

#### Scenario: RemovePreCommitHook
- **GIVEN** A git repository with a pre-commit hook installed
- **WHEN** openlore drift --uninstall-hook is executed
- **THEN** The pre-commit hook is removed

### Requirement: DecisionApiWritesUseAtomicCompareAndSwap

The decision-writing API functions (`openloreRecordDecision`, `openloreConsolidateDecisions`,
`openloreSyncDecisions`) SHALL persist through the shared atomic compare-and-swap store path
(`updateDecisionStore`), so a write committed concurrently by another path (e.g. the MCP
`record_decision` handler or a background consolidation) is never silently clobbered.
`openloreRecordDecision` SHALL derive the decision id from the committed store's `sessionId`
so repeated records within a session deduplicate correctly.

#### Scenario: Concurrent API record and MCP record lose no decision
- **GIVEN** an `openloreRecordDecision` call and a concurrent `record_decision` against the same store
- **WHEN** both complete
- **THEN** the persisted store contains both decisions — neither write is lost

### Requirement: FilteredForceGenerationPreservesUnselectedDomains

The generation API SHALL treat a domain filter as the complete write scope, not as authorization
to delete domain specifications outside that scope. Forced stale-domain cleanup SHALL run only for
an unfiltered, non-ADR generation. Configuration metadata and the RAG manifest SHALL be derived
from the complete generated set rather than the filtered write set.

#### Scenario: Force regeneration of one domain is non-destructive

- **GIVEN** existing `auth` and `billing` domain specifications
- **WHEN** the API generates only `auth` with `force: true`
- **THEN** the `billing` specification remains unchanged

#### Scenario: Filtered API generation retains complete metadata

- **GIVEN** generated `auth` and `billing` domains
- **WHEN** the API writes only `auth`
- **THEN** configuration metadata and the RAG manifest still include `billing`

### Requirement: ApiDecisionSyncRespectsStatusTransitions

`openloreSyncDecisions` SHALL apply the decision status-transition rules when given explicit
ids: a decision in a terminal `rejected` state SHALL NOT be resurrected to `approved` and
synced into the specs. Only a legitimate transition results in a sync.

#### Scenario: A rejected decision cannot be synced by id

- **GIVEN** a decision a human rejected
- **WHEN** an embedder calls `openloreSyncDecisions({ ids: [that id] })`
- **THEN** the decision is not approved or written into the specs

### Requirement: ApiGenerateDoesNotMutateProcessTls

`openloreGenerate` SHALL NOT disable TLS certificate verification for the host process. TLS
behavior SHALL be scoped to the LLM service path and keyed on the LLM `sslVerify` setting, not
on the embedding endpoint's `skipSslVerify`.

#### Scenario: An embedding TLS setting does not weaken the host process

- **GIVEN** a config with `embedding.skipSslVerify: true` and default LLM TLS
- **WHEN** an embedder calls `openloreGenerate`
- **THEN** the host process's global TLS verification is unchanged

### Requirement: ApiRecordedDecisionsDeclareAgentOrigin

`openloreRecordDecision` SHALL mark every directly recorded draft as
`agent-recorded` so downstream approval surfaces never infer an absent provenance value.

#### Scenario: API decision provenance is explicit

- **GIVEN** an embedder records an architectural decision through the API
- **WHEN** the pending decision is persisted or listed
- **THEN** its content origin is `agent-recorded`

### Requirement: ApiVerificationProgressQualifiesCompositeConfidence

The verification API SHALL describe `overallConfidence` progress as a weighted
mixed-evidence composite so an embedder does not mistake the aggregate for a purely
deterministic confidence measurement.

#### Scenario: Progress names the mixed evidence basis

- **GIVEN** verification completes successfully through the programmatic API
- **WHEN** the completion progress event reports `overallConfidence`
- **THEN** the message identifies the value as a weighted mixed-evidence composite

### Requirement: ApiIsAFacadeOverTheCliCore

The programmatic API (`openloreAnalyze` / `openloreRun` / `openloreGenerate`) SHALL be a facade
over the same analysis and generation core the CLI uses, not a parallel reimplementation. In
particular it SHALL respect the config include/exclude patterns, write `fingerprint.json`, run the
inventory extractors, build the keyword/spec indexes, and resolve the LLM provider identically to
the CLI, so an index produced through the API is equivalent to one produced by `openlore analyze`.

#### Scenario: Analyze through the API matches the CLI

- **GIVEN** a repo with configured exclude patterns and a keyless configured provider
- **WHEN** an embedder calls `openloreAnalyze` (or `openloreRun`)
- **THEN** excludes are respected, `fingerprint.json` is written, the inventories and indexes are
  built, and the keyless provider resolves — the same as the CLI

### Requirement: ApiResultsDiscloseCacheAndDegradation

API results SHALL disclose whether they were served from cache (a `fromCache` marker) and SHALL
disclose a missing or corrupt artifact as a degraded result rather than substituting a fabricated
empty graph. One freshness predicate SHALL govern both entry points.

#### Scenario: A cached or degraded result is not mistaken for fresh/complete

- **GIVEN** a stale cache or a missing dependency-graph artifact
- **WHEN** an API function returns
- **THEN** the result carries `fromCache: true` (for cache) or a disclosed degraded/missing field
  (for the artifact), never an undisclosed all-zeros graph

### Requirement: ApiHasNoConsoleSideEffectsAndTypedErrors

The API SHALL make no console side effects when a quiet/logger option is set (so a host using
stdout for protocol framing is not corrupted), SHALL throw typed `OpenLoreError` values with stable
codes (`no-config`, `no-analysis`, `no-api-key`, `pipeline-failed` carrying `cause`) rather than raw
internal errors, SHALL report its real package version, and SHALL type dry-run results honestly.

#### Scenario: An embedder branches on error codes without string-matching

- **GIVEN** a repo with no analysis
- **WHEN** an API function is called
- **THEN** it throws `OpenLoreError` with a stable `no-analysis` code, and emits no console output
  under the quiet option

### Requirement: RuntimeReadinessIsPublishedAsAValue

The programmatic API SHALL publish functional readiness as a returned value, not as something a
host infers from a live process or a transport payload. The value SHALL distinguish, at minimum:
whether the runtime is available, whether the index is absent, building, ready, or degraded, which
index artifacts are degraded when it is, whether a freshness watcher is healthy, stopped, or of
unknown state, and whether a background repair is in progress. When the result is not ready it
SHALL carry a typed reason code with a human-readable message.

The answer SHALL be meaningful from disk alone. A discoverable daemon MAY refine it; the absence of
a daemon SHALL NOT make readiness unanswerable, and SHALL NOT be reported as "unavailable" when the
index on disk is present and whole.

#### Scenario: Readiness is answered with no daemon running

- **GIVEN** a repository with a complete index on disk and no `openlore serve` daemon
- **WHEN** a host asks for readiness
- **THEN** it receives `index: 'ready'` and an available runtime, with no request issued to any host

#### Scenario: A partial index is degraded, not ready

- **GIVEN** a repository whose index is missing or has a corrupt artifact
- **WHEN** a host asks for readiness
- **THEN** the result is `index: 'degraded'` and names each degraded artifact and whether it was
  missing or corrupt

#### Scenario: A live process is not evidence of readiness

- **GIVEN** a running daemon serving a repository whose index has not been built
- **WHEN** a host asks for readiness
- **THEN** the result is `index: 'absent'` with a typed reason — never "ready" because a process
  answered

### Requirement: IndexFreshnessIsAnsweredWithoutReanalysis

The programmatic API SHALL answer "does the persisted index represent the current working tree?"
without running an analysis. The answer SHALL be a comparison of the working tree's computed
fingerprint against the fingerprint the index was built from, and SHALL report whether they match,
the fingerprint itself when one exists, and, when they do not match, the reason: that no index
exists, that no fingerprint baseline was ever recorded, that the fingerprint differs, or that the
index does not record the configuration it was computed under.

Because the fingerprint depends on the analyzed corpus, and the corpus depends on per-invocation
inputs that are not otherwise persisted, analysis SHALL record the configuration values its
fingerprint was computed under alongside the fingerprint itself, and this comparison SHALL use those
recorded values. An index that does not record them SHALL be reported as not assessable rather than
compared under a guessed configuration: the answer is never a match this function cannot prove, and
never a mismatch it cannot distinguish from a missing input.

This is the same staleness judgement the federation registry makes about a peer repository, made
about the local one. Calling it SHALL NOT write any artifact, acquire analysis ownership, or start
an analysis.

#### Scenario: A branch checkout is a snapshot transition

- **GIVEN** an index built from the tree at commit A and a working tree checked out at commit B
  with different source content
- **WHEN** a host asks whether the index matches the working tree
- **THEN** the result reports no match with a fingerprint-mismatch reason, and no analysis is started

#### Scenario: An unanalyzed repository is distinguished from a stale one

- **GIVEN** a repository that has never been analyzed
- **WHEN** a host asks whether the index matches the working tree
- **THEN** the result reports no match with a no-index reason — distinct from a fingerprint mismatch

#### Scenario: An unchanged tree matches

- **GIVEN** an index built from the current working tree with no subsequent source edit
- **WHEN** a host asks whether the index matches the working tree
- **THEN** the result reports a match and carries the fingerprint

#### Scenario: A narrowed corpus is not a false mismatch

- **GIVEN** an index built with an analysis invocation that excluded part of the repository, and a
  working tree unchanged since
- **WHEN** a host asks whether the index matches the working tree
- **THEN** the result reports a match — the comparison uses the configuration the index recorded,
  not the configuration a fresh default invocation would use

#### Scenario: An index that recorded no configuration is not assessable

- **GIVEN** an index whose fingerprint artifact does not record the configuration it was computed
  under
- **WHEN** a host asks whether the index matches the working tree
- **THEN** the result reports no match with a reason stating the configuration was not recorded, and
  does not present a computed comparison as authoritative

### Requirement: AnalysisOwnershipIsReadableWithoutProvokingIt

The programmatic API SHALL publish a non-blocking read of analysis ownership. The read SHALL report
whether an analysis is in progress and, when one is, the owner payload, the elapsed time, and the
heartbeat age — the same three facts the in-progress error already carries. Learning that another
process owns the analysis SHALL NOT require starting an analysis that then fails.

The read SHALL never acquire, steal, or wait for ownership. A stale lock left by a crashed holder
SHALL be reported as no analysis in progress, consistent with how ownership acquisition treats it.

#### Scenario: A host reports a competing analysis without competing

- **GIVEN** another process holding analysis ownership of the repository with a healthy heartbeat
- **WHEN** a host reads analysis status
- **THEN** it receives in-progress with the owner, elapsed time, and heartbeat age, and no analysis
  was started or attempted

#### Scenario: A crashed holder is not an analysis in progress

- **GIVEN** an ownership lock whose holder died, leaving the lock stale
- **WHEN** a host reads analysis status
- **THEN** the result reports no analysis in progress

### Requirement: FederationRegistryIsReadableWithoutWriting

The programmatic API SHALL publish a read of the federation registry that returns the registered
repository entries together with each peer's evaluated index state. The read SHALL NOT create,
modify, remove, or baseline any registry entry; registration remains an explicit user act through
the CLI and tools. A host SHALL be able to state what a federated answer covered, and to
demonstrate that it never wrote the registry.

#### Scenario: A host enumerates federated peers

- **GIVEN** a federation registry with registered repositories in varying index states
- **WHEN** a host reads the registry
- **THEN** it receives each entry and its evaluated state, and the registry file is byte-identical
  afterwards

#### Scenario: An empty registry is not an error

- **GIVEN** a machine with no federation registry
- **WHEN** a host reads the registry
- **THEN** it receives an empty list of repositories, not a thrown error

### Requirement: DaemonLifecycleIsAHandleNotAProcess

The programmatic API SHALL expose starting the local daemon as a call that returns a live handle —
carrying the bound host, port, base URL, and token, and a `close()`. Options SHALL be typed values
rather than CLI strings: a numeric port where zero requests an ephemeral one, and an idle timeout in
milliseconds where zero disables it. There SHALL be no stop-the-other-daemon option on this call.

A start that cannot proceed for ANY reason SHALL throw a typed error — static configuration
refusals and runtime outcomes alike, including lock contention, an incompatible or draining
announced daemon, and a token or preset posture mismatch. On no path SHALL the call set a process
exit code, write to the console, or return an absent handle to signal failure. A host embedding this
call does not own the process it runs in, and a failure that has already mutated that process is not
a thrown error.

A returned handle SHALL declare whether it owns the server it addresses. When the handle owns the
server, `close()` SHALL stop it, without signalling the process. When a compatible daemon is already
running for the working tree, the call SHALL by default refuse with a typed error naming that
daemon's address rather than returning a handle; a caller MAY explicitly opt in to addressing the
existing daemon, and the handle it then receives SHALL declare that it does not own the server and
its `close()` SHALL release the caller's reference without stopping it. A handle whose `close()`
does not stop a server SHALL NEVER be indistinguishable from one that does.

#### Scenario: A host holds and releases a daemon

- **GIVEN** a supervising host that starts a daemon for a working tree
- **WHEN** the host closes the returned handle
- **THEN** the server stops, its discovery descriptor no longer resolves to a live daemon, and no
  signal was sent to any process

#### Scenario: A refused configuration throws instead of exiting

- **GIVEN** a start request that the daemon must refuse — for example a non-loopback bind with no
  token, or an unknown preset
- **WHEN** a host issues it
- **THEN** a typed error is thrown carrying the reason, the host process's exit code is unchanged,
  and nothing is written to the console

#### Scenario: A runtime refusal is as clean as a static one

- **GIVEN** a start request that fails after the startup lock is taken — contention, an
  incompatible or draining announced daemon, or a token/preset posture mismatch
- **WHEN** a host issues it
- **THEN** a typed error is thrown, the host process's exit code is unchanged, and nothing is
  written to the console

#### Scenario: An already-running daemon is not silently adopted

- **GIVEN** a compatible daemon already running for the working tree
- **WHEN** a host starts a daemon without opting in to addressing an existing one
- **THEN** a typed error is thrown naming the running daemon's address, and no handle is returned

#### Scenario: An adopted daemon is not misreported as owned

- **GIVEN** a compatible daemon already running for the working tree
- **WHEN** a host explicitly opts in to addressing it and later closes the handle
- **THEN** the handle declares that it does not own the server, and closing it releases the
  reference while the daemon stays running

#### Scenario: An ephemeral port is reported back

- **GIVEN** a start request with port zero
- **WHEN** the daemon binds
- **THEN** the handle carries the actual bound port and a base URL addressing it

### Requirement: SupervisingHostReadsNeedNoGenerationConfiguration

The readiness, index-freshness, analysis-status, and federation reads SHALL be pure reads: no
artifact write, no LLM call, and no LLM-provider configuration required. A host that only indexes a
working tree SHALL be able to call all of them on a repository with no provider credentials
configured, exactly as it can already call analysis.

Each SHALL accept the same base options as the existing API functions — root path, config path,
quiet, an abort signal, and a progress callback — SHALL be silent on the console by default, SHALL
never control the process, and SHALL report failure through the API's typed error type.

#### Scenario: No provider configured

- **GIVEN** a repository with no LLM provider credentials in the environment or config
- **WHEN** a host calls each of the readiness, index-state, analysis-status, and federation reads
- **THEN** each returns its value, and none throws for missing provider configuration

#### Scenario: The reads leave no trace

- **GIVEN** a repository with an existing index
- **WHEN** a host calls each read
- **THEN** no file under the repository is created or modified by the calls

### Requirement: V2 Audit Summary Remains Source Compatible

The public v2 `AuditReport.summary` contract SHALL retain numeric fields for covered functions,
coverage percentage, uncovered functions, hub gaps, and orphan requirements. Consumers SHALL use
`mappingCoverage.state` as the authoritative availability signal; compatibility zeros in an
unavailable public-API report SHALL NOT be presented as observed coverage by OpenLore's CLI, MCP,
or composite surfaces.

#### Scenario: Existing TypeScript consumer still compiles

- **GIVEN** a v2 consumer that assigns an audit summary metric to a `number`
- **WHEN** it compiles against the updated package declarations
- **THEN** the assignment remains valid without a nullable migration

#### Scenario: Agent-facing degradation remains honest

- **GIVEN** the public audit API reports unavailable mapping coverage with compatibility zeros
- **WHEN** the report is served through the CLI, MCP, or a specification composite
- **THEN** the surface presents coverage as unavailable and mapping-dependent MCP/composite values
  are `null`, never as an observed zero

### Requirement: ConfigurationManagementIsDaemonIndependentAndDependencyLight

The package SHALL expose a versioned configuration-management API for inspection, preview,
authorized application, verification and revert through a dependency-light entry point.
Observational operations SHALL work without a generation provider, structural index or live
daemon and SHALL NOT import or start the analyzer as an inspection prerequisite. Host roots,
permissions and lifecycle callbacks SHALL be passed separately from repository evidence.

#### Scenario: An embedding host has no usable daemon
- **GIVEN** a host with only the installed OpenLore package and an incompatible or absent daemon
- **WHEN** it imports the configuration entry point and inspects its project
- **THEN** it receives configuration/runtime evidence without starting a daemon, analysis or LLM

#### Scenario: Inspection runs without host mutation permissions
- **GIVEN** a read-only host authorization for the selected repository
- **WHEN** the host requests inspection or preview
- **THEN** available evidence and a plan can be returned without mutating files or processes

### Requirement: ConfigurationOperationsReturnComparableTypedReceipts

The API SHALL return versioned reports, revision-bound plans and per-phase receipts that distinguish
blocked, stale, applied-pending-verification, partial, failed, verified and reverted results.
Operations SHALL honor cancellation and bounded work, avoid process exits and console output,
and not persist configuration during a read. Credentials and private authorization material SHALL
not appear in diagnostics, shareable plans or receipts.

#### Scenario: A caller cancels a bounded survey
- **GIVEN** an inspection with a caller cancellation signal
- **WHEN** cancellation occurs
- **THEN** work stops through the documented typed cancellation contract without config or runtime mutation

#### Scenario: Runtime activation fails after config publication
- **GIVEN** config publication succeeded but the host cannot restart its daemon
- **WHEN** application returns
- **THEN** the receipt separately reports the published revision and pending or failed runtime effect
- **AND** it neither claims verified success nor silently restores an earlier whole-file snapshot

## Decisions

> Decision pointer: e8a8b597 — "Carry the analyzed project root into local CLI provider execution" is recorded in `openspec/specs/llm/spec.md`; it also affects this domain.
