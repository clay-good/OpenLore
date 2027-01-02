/**
 * openlore doctor command
 *
 * Self-diagnostic tool that checks all prerequisites and surfaces actionable
 * fixes when something is misconfigured or missing.
 */

import { compatibleEndpoint } from '../../core/runtime/compatible-endpoint.js';
import { resolveGenerationProvider } from '../../core/runtime/llm-provider-resolution.js';
import { Command } from 'commander';
import { anchorOnlyState, anchorOnlyStateText } from '../../core/spec-sources/anchor-state.js';
import { sanitizeForTerminal as safe } from '../../utils/misc.js';
import { embeddingTlsRelaxed, withRelaxedTls } from '../../core/services/tls-scope.js';
import { access, stat, readFile, realpath } from 'node:fs/promises';
import { globalOpenLoreConfigPath } from '../../utils/config-layers.js';
import { constants as fsConstants } from 'node:fs';
import { join, relative } from 'node:path';
import { homedir } from 'node:os';
import { logger } from '../../utils/logger.js';
import { palette } from '../../utils/colors.js';
import {
  InvalidOpenLoreConfigError,
  readOpenLoreConfig,
  readOpenLoreConfigData,
  normalizeOpenLoreConfig,
  resolveOpenLoreConfigPath,
} from '../../core/services/config-manager.js';
import { validateOpenLoreConfig } from '../../core/services/config-schema.js';
import type { OpenLoreConfig } from '../../types/index.js';
import type { Embedder } from '../../core/analyzer/embedding-service.js';
import {
  backgroundSemanticAllowed,
  indexCapabilityAgreement,
  isKeywordRetrievalMode,
  resolveEmbedder,
  semanticProviderConfigured,
  servedRetrievalMode,
  SEMANTIC_UPGRADE_HINT,
} from '../../core/analyzer/embedder.js';
import { readIndexReceipt } from '../../core/analyzer/analysis-indexes.js';
import { VectorIndex } from '../../core/analyzer/vector-index.js';
import { EdgeStore } from '../../core/services/edge-store.js';
import { createLLMService, ProviderName } from '../../core/services/llm-service.js';
import { isSqliteAvailable } from '../node-version-guard.js';
import {
  MIN_NODE_MAJOR_VERSION,
  MIN_NODE_MINOR_VERSION,
  ANALYSIS_AGE_WARNING_HOURS,
  MIN_DISK_SPACE_FAIL_MB,
  MIN_DISK_SPACE_WARN_MB,
  OPENLORE_DIR,
  OPENLORE_ANALYSIS_SUBDIR,
  OPENLORE_CONFIG_REL_PATH,
  OPENSPEC_SPECS_SUBDIR,
  ARTIFACT_REPO_STRUCTURE,
  ARTIFACT_PARSE_HEALTH,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENAI_COMPAT_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_COPILOT_MODEL,
  DEFAULT_MAX_FILES,
  FINGERPRINT_BUDGET_TOP_OFFENDERS,
} from '../../constants.js';
import { analysisConfigFingerprintInput, analysisGeneratedExcludes } from '../../core/analyzer/analysis-core.js';
import { formatBytes } from '../../core/analyzer/memory-strategy.js';
import {
  DEFAULT_FINGERPRINT_MAX_BYTES,
  largestCorpusPaths,
  walkFingerprintCorpus,
} from '../../core/services/mcp-handlers/utils.js';
import {
  refuseRepoConfiguredEndpoint,
  rejectRepoConfiguredTlsOptOut,
  resolveTrustedCompatBase,
  resolveTrustedSslVerify,
} from '../../core/services/repo-config-trust.js';
import { describeExclusions, totalExcluded, type ParseHealthReport } from '../../core/analyzer/parse-health.js';
import { describeScriptContainerBoundaries } from '../../core/analyzer/sfc-script-extractor.js';
import { describeMemoryDegradation } from '../../core/analyzer/memory-strategy.js';
import type { GovernanceFinding } from '../../core/services/mcp-handlers/enforcement-policy.js';
import { configuredSpecRoot, isUnderSpecRoot, specRootPath } from '../../core/services/mcp-handlers/spec-paths.js';
import { detectCorpusIntegrity } from '../../core/decisions/corpus-integrity.js';
import { detectInjectionShapes, INJECTION_SHAPE_LIMITS } from '../../core/services/served-content.js';
import { redactSecretTextWithKnownValues } from '../../core/services/secret-redaction.js';
import { execFileGit as execFileAsync } from '../../utils/git-exec.js';
import { toRepositoryPath } from '../../core/analyzer/file-walker.js';
import {
  hookManagerWarning,
  isResolvedGitRepository,
  resolveGitHookTarget,
} from '../git-hooks.js';
import { assessWiring, missingLauncherPaths } from '../install/wiring-scope.js';
import { assessCliWiring, assessPluginInstall } from '../install/plugin-wiring.js';
import { openloreCliEntry } from '../../utils/platform-command.js';
import { jsonOutput } from '../output.js';
import { confinedOpenspecRel } from '../../utils/openspec-dir.js';
import { readRegularFile } from '../../utils/regular-file.js';


// ============================================================================
// TYPES
// ============================================================================

type CheckStatus = 'ok' | 'warn' | 'fail';

/**
 * A machine-readable remediation for a check `--fix` can execute (change:
 * make-index-self-healing). Present ONLY on checks whose printed `fix:` hint maps
 * to a safe, in-process action, so `--fix` runs exactly what a check surfaced and
 * nothing more. Internal — stripped from `--json` so the read-only output contract
 * is byte-compatible.
 */
type Remediation =
  | { kind: 'analyze'; label: string }
  | { kind: 'rewire-mcp'; label: string }
  | { kind: 'rewire-user-scope'; label: string };

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
  remediation?: Remediation;
  findings?: GovernanceFinding[];
}

const DOCTOR_CREDENTIAL_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_COMPAT_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'EMBED_API_KEY',
] as const;

async function knownDoctorCredentials(rootPath: string): Promise<string[]> {
  const values = DOCTOR_CREDENTIAL_ENV_VARS.flatMap(name => process.env[name] ? [process.env[name]!] : []);
  try {
    const config = await readOpenLoreConfig(rootPath);
    if (config?.embedding?.apiKey) values.push(config.embedding.apiKey);
  } catch {
    // A malformed config is already reported by its check; environment credentials
    // still cross the redaction boundary below.
  }
  return values;
}

function redactDoctorResults(checks: CheckResult[], knownCredentials: readonly string[]): CheckResult[] {
  return checks.map(check => ({
    ...check,
    detail: redactSecretTextWithKnownValues(check.detail, knownCredentials).value,
    ...(check.fix === undefined
      ? {}
      : { fix: redactSecretTextWithKnownValues(check.fix, knownCredentials).value }),
  }));
}

// ============================================================================
// INDIVIDUAL CHECKS
// ============================================================================

async function checkNodeVersion(): Promise<CheckResult> {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const min = `${MIN_NODE_MAJOR_VERSION}.${MIN_NODE_MINOR_VERSION}`;
  const versionOk =
    major > MIN_NODE_MAJOR_VERSION ||
    (major === MIN_NODE_MAJOR_VERSION && minor >= MIN_NODE_MINOR_VERSION);
  // Probe the capability itself, not just the version number: a Node whose version
  // satisfies the floor but on which `node:sqlite` is not loadable (e.g. 23.0–23.3,
  // or a stripped distro build) must not be blessed as `ok`.
  const sqliteOk = isSqliteAvailable();
  if (versionOk && sqliteOk) {
    return { name: 'Node.js version', status: 'ok', detail: `v${process.versions.node}` };
  }
  if (!sqliteOk) {
    return {
      name: 'Node.js version',
      status: 'fail',
      detail: `v${process.versions.node} — node:sqlite unavailable on this Node`,
      fix: `Switch to Node ${min}+ (\`nvm use ${MIN_NODE_MAJOR_VERSION}\`) or install from https://nodejs.org/ — node:sqlite must be available without runtime flags or the MCP server will crash at first import`,
    };
  }
  return {
    name: 'Node.js version',
    status: 'fail',
    detail: `v${process.versions.node} (requires >=${min} for node:sqlite)`,
    fix: `Switch to Node ${min}+ (\`nvm use ${MIN_NODE_MAJOR_VERSION}\`) or install from https://nodejs.org/ — a .nvmrc pinned to an older Node will crash the MCP server`,
  };
}

async function checkGit(rootPath: string): Promise<CheckResult> {
  const gitDir = join(rootPath, '.git');
  try {
    await access(gitDir);
  } catch {
    return {
      name: 'Git repository',
      status: 'warn',
      detail: 'No .git directory found',
      fix: "Run 'git init' — drift detection requires git",
    };
  }

  try {
    await execFileAsync('git', ['--version'], { cwd: rootPath });
    return { name: 'Git repository', status: 'ok', detail: 'Git repository detected' };
  } catch {
    return {
      name: 'Git repository',
      status: 'warn',
      detail: '.git found but git binary not on PATH',
      fix: 'Install git from https://git-scm.com/',
    };
  }
}

const OPENLORE_PRE_COMMIT_MARKER = /# openlore-(?:enforcement|decisions|drift|blast-radius|impact-certificate)-hook/;

/**
 * The absolute Node + CLI paths OpenLore's own hook blocks pin (`renderTrustedHookCommand`
 * writes `'<node>' '<cli.js>' …`). Only OpenLore's marked blocks are read, so a quoted
 * path in the user's own hook lines (`sed '/^#/d'`) is never mistaken for a launcher.
 */
function pinnedHookLaunchers(hook: string): string[] {
  const quoted = `'(?:[^']|'"'"')*'`;
  const unquote = (token: string): string => token.slice(1, -1).replace(/'"'"'/g, "'");
  const isAbsolute = (p: string): boolean => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
  const paths: string[] = [];
  for (const block of hook.match(/# openlore-[a-z-]+-hook[\s\S]*?# end-openlore-[a-z-]+-hook/g) ?? []) {
    for (const [, nodeToken, cliToken] of block.matchAll(new RegExp(`(${quoted})[ \\t]+(${quoted})`, 'g'))) {
      const node = unquote(nodeToken);
      const cli = unquote(cliToken);
      if (isAbsolute(node) && /(^|[\\/])node(\.exe)?$/i.test(node) && isAbsolute(cli) && cli.endsWith('.js')) {
        paths.push(node, cli);
      }
    }
  }
  return paths;
}

/** Verify that an installed OpenLore gate is on Git's active, executable hook path. */
export async function checkHookReachability(rootPath: string): Promise<CheckResult> {
  const target = await resolveGitHookTarget(rootPath, 'pre-commit');
  if (!(await isResolvedGitRepository(rootPath, target))) {
    return { name: 'Git hook reachability', status: 'ok', detail: 'not a Git repository; no hook to check' };
  }

  let activeContent = '';
  try { activeContent = await readFile(target.hookPath, 'utf-8'); } catch { /* absent */ }
  if (OPENLORE_PRE_COMMIT_MARKER.test(activeContent)) {
    try {
      await access(target.executionPath, fsConstants.X_OK);
      // The gate pins an absolute Node + CLI. A removed Node version (e.g. after
      // `brew upgrade node`) leaves an executable hook that fails every commit.
      const missing: string[] = [];
      for (const path of pinnedHookLaunchers(activeContent)) {
        try { await access(path); } catch { missing.push(path); }
      }
      if (missing.length > 0) {
        return {
          name: 'Git hook reachability',
          status: 'fail',
          detail: `OpenLore gate at ${target.hookPath} runs a launcher that no longer exists (${missing.join(', ')}), so every commit fails`,
          fix: "Run 'openlore install' to re-wire the hook to this install",
        };
      }
      return {
        name: 'Git hook reachability',
        status: 'ok',
        detail: target.executionPath === target.hookPath
          ? `OpenLore gate is installed and executable at ${target.hookPath}`
          : `OpenLore gate is installed at ${target.hookPath} and reachable through ${target.executionPath}`,
      };
    } catch {
      return {
        name: 'Git hook reachability',
        status: 'warn',
        detail: `OpenLore gate is installed at ${target.hookPath} but Git cannot execute ${target.executionPath}`,
        fix: target.manager
          ? hookManagerWarning(target, 'openlore enforce --hook')
          : `Run chmod +x ${JSON.stringify(target.executionPath)}`,
      };
    }
  }

  const legacyPath = join(rootPath, '.git', 'hooks', 'pre-commit');
  if (legacyPath !== target.hookPath) {
    try {
      const shadowed = await readFile(legacyPath, 'utf-8');
      if (OPENLORE_PRE_COMMIT_MARKER.test(shadowed)) {
        return {
          name: 'Git hook reachability',
          status: 'warn',
          detail: `OpenLore gate is installed but unreachable at ${legacyPath}; Git uses ${target.effectiveHooksDir}`,
          fix: target.canInstall
            ? 'Re-run the OpenLore hook installer so it writes to the effective hooks directory'
            : hookManagerWarning(target, 'openlore enforce --hook'),
        };
      }
    } catch { /* no shadowed legacy hook */ }
  }

  if (!target.canInstall) {
    return {
      name: 'Git hook reachability',
      status: 'warn',
      detail: `No reachable OpenLore gate is wired through ${target.manager}`,
      fix: hookManagerWarning(target, 'openlore enforce --hook'),
    };
  }
  return { name: 'Git hook reachability', status: 'ok', detail: 'No OpenLore Git gate installed (optional)' };
}

async function checkConfig(rootPath: string): Promise<CheckResult> {
  const configPath = resolveOpenLoreConfigPath(rootPath);
  // Report the path actually read: the relative form for the default in-repo
  // location, the real path when --config redirected it elsewhere (never a
  // hardcoded ".openlore/config.json" that would misname an explicit --config).
  const rel = relative(rootPath, configPath);
  const shown = rel && !rel.startsWith('..') ? rel : configPath;
  try {
    const config = await readOpenLoreConfig(rootPath);
    if (!config) {
      const exists = await access(configPath).then(() => true, () => false);
      return {
        name: 'openlore config',
        status: exists ? 'fail' : 'warn',
        detail: exists ? `${shown} exists but could not be parsed` : `${shown} not found or user configuration could not be read`,
        fix: exists ? `Delete ${shown} and run 'openlore init'` : "Run 'openlore install' for one-command setup, or 'openlore init' to configure manually",
      };
    }
    // With only user-wide defaults the project file is still absent: say so, not "exists".
    const projectFileExists = await access(configPath).then(() => true, () => false);
    return {
      name: 'openlore config',
      status: 'ok',
      detail: projectFileExists
        ? `${shown} (project: ${config.projectType})`
        : `no ${shown}; using user-wide defaults from ${globalOpenLoreConfigPath()} (project: ${config.projectType})`,
    };
  } catch (error) {
    if (error instanceof InvalidOpenLoreConfigError) {
      return {
        name: 'openlore config',
        status: 'fail',
        detail: error.message,
        fix: `Correct the named keys in ${shown}, or re-run 'openlore init'`,
      };
    }
    return {
      name: 'openlore config',
      status: 'warn',
      detail: `${shown} not found`,
      fix: "Run 'openlore install' for one-command setup (wires your agent + builds the index), or 'openlore init' to configure manually",
    };
  }
}

/**
 * Config-schema check (change: add-config-schema-validation): surface unknown keys
 * (typo'd sections silently dropped today), type mismatches, and version skew in
 * `.openlore/config.json`. Reads the raw file and validates directly so the findings
 * appear as one structured check. Clean/absent configs report ok; unusable configs also
 * make `checkConfig` fail through the same validator-backed read boundary.
 */
async function checkConfigSchema(rootPath: string): Promise<CheckResult> {
  let parsed: unknown;
  try {
    parsed = await readOpenLoreConfigData(rootPath);
  } catch {
    // No config, or unparseable JSON — checkConfig already reports both. Nothing to add.
    return { name: 'Config schema', status: 'ok', detail: 'no config to validate' };
  }
  if (parsed === null) return { name: 'Config schema', status: 'ok', detail: 'no config to validate' };
  const normalized = normalizeOpenLoreConfig(parsed);
  const findings = [...normalized.findings, ...validateOpenLoreConfig(normalized.config)];
  if (findings.length === 0) {
    return { name: 'Config schema', status: 'ok', detail: 'all required fields present and all declared fields well-typed' };
  }
  const missing = findings.filter(f => f.kind === 'missing-required');
  const backfilled = findings.filter(f => f.kind === 'default-added');
  const other = findings.filter(f => f.kind !== 'missing-required' && f.kind !== 'default-added');
  const parts = [
    ...(missing.length > 0
      ? [`missing required keys: ${missing.map(f => f.key).join(', ')} — re-run 'openlore init'`]
      : []),
    ...(backfilled.length > 0
      ? [`using compatibility defaults: ${backfilled.map(f => f.message).join('; ')}`]
      : []),
    ...other.slice(0, 3).map(f => f.message),
  ];
  const undisclosed = Math.max(0, other.length - 3);
  const summary = parts.join('; ');
  const more = undisclosed > 0 ? ` (+${undisclosed} more)` : '';
  return {
    name: 'Config schema',
    status: 'warn',
    detail: `${findings.length} config finding(s): ${summary}${more}`,
    fix: missing.length > 0 || other.length > 0
      ? `Edit ${OPENLORE_CONFIG_REL_PATH} to correct the key(s), or re-run 'openlore init'`
      : `Add the listed default key(s) to ${OPENLORE_CONFIG_REL_PATH} to silence this compatibility warning`,
  };
}

/**
 * Diagnose instruction-shaped text at the human-review boundary. By default we
 * inspect locally recorded memory plus changed spec/decision files; already
 * reviewed corpus content is not re-litigated on every doctor run.
 */
export async function checkServedContentTrust(
  rootPath: string,
  explicitFiles?: string[],
): Promise<CheckResult> {
  // POSIX, because `candidate` becomes a governance finding's `subject` — a value an operator's
  // enforcement policy matches on (#458). The other branch of this same set, harvested from
  // `git status --porcelain`, is POSIX on every platform, so a native `join` here made ONE result
  // array carry two separator conventions at once, and only on Windows. The read below re-joins
  // against `rootPath`, and Node accepts `/` there.
  const candidates = new Set<string>(explicitFiles ?? [
    toRepositoryPath(join(OPENLORE_DIR, 'memory', 'notes.json')),
    toRepositoryPath(join(OPENLORE_DIR, 'decisions', 'pending.json')),
  ]);
  if (!explicitFiles) {
    // Changed spec and decision files are those under this project's spec root (`openspecPath`).
    const specRoot = (await configuredSpecRoot(rootPath, { readOnly: true })).relative;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
        { cwd: rootPath },
      );
      for (const record of stdout.split('\0')) {
        if (record.length < 4) continue;
        const path = record.slice(3);
        if (isUnderSpecRoot(path, specRoot) && path.endsWith('.md')) {
          candidates.add(path);
        }
      }
    } catch {
      // Non-git roots still get the local-memory check.
    }
  }

  const findings: GovernanceFinding[] = [];
  for (const candidate of [...candidates].sort()) {
    let content: string;
    try { content = await readRegularFile(join(rootPath, candidate)); } catch { continue; }
    for (const text of servedContentStrings(candidate, content)) {
      for (const match of detectInjectionShapes(text)) {
        findings.push({
          code: 'injection-shaped-content',
          severity: 'warning',
          source: 'doctor',
          subject: candidate,
          message: `${match.shape}: ${JSON.stringify(match.excerpt)}. ${INJECTION_SHAPE_LIMITS}`,
        });
      }
    }
  }

  if (findings.length === 0) {
    return {
      name: 'Served content trust',
      status: 'ok',
      detail: `no lexical injection shapes found. ${INJECTION_SHAPE_LIMITS}`,
    };
  }
  return {
    name: 'Served content trust',
    status: 'warn',
    detail: `${findings.length} advisory finding(s). ${INJECTION_SHAPE_LIMITS}`,
    findings,
    fix: 'Review the named content and its provenance; do not rewrite it automatically.',
  };
}

/** Validate the governance corpus as a closed typed graph. Read-only and offline. */
export async function checkCorpusIntegrity(rootPath: string): Promise<CheckResult> {
  try {
    const config = await readOpenLoreConfig(rootPath);
    const findings = await detectCorpusIntegrity(rootPath, { openspecPath: confinedOpenspecRel(rootPath, config?.openspecPath) });
    if (findings.length === 0) {
      return {
        name: 'Corpus integrity',
        status: 'ok',
        detail: 'all declared governance references resolve',
      };
    }
    const errors = findings.filter((finding) => finding.severity === 'error').length;
    return {
      name: 'Corpus integrity',
      status: errors > 0 ? 'fail' : 'warn',
      detail: `${findings.length} finding(s): ${errors} graph error(s), ${findings.length - errors} advisory`,
      findings,
      fix: 'Repair the named corpus references; OpenLore never rewrites governance edges automatically.',
    };
  } catch (error) {
    return {
      name: 'Corpus integrity',
      status: 'warn',
      detail: `check unavailable: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Restore readable OpenSpec and .openlore decision/memory stores, then rerun doctor.',
    };
  }
}

/** JSON stores serve their string values, not their serialized line layout. */
function servedContentStrings(candidate: string, content: string): string[] {
  if (!candidate.endsWith('.json')) return [content];
  try {
    const values: string[] = [];
    const visit = (value: unknown): void => {
      if (typeof value === 'string') values.push(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') Object.values(value).forEach(visit);
    };
    visit(JSON.parse(content));
    return values;
  } catch {
    return [content];
  }
}

async function checkAnalysis(rootPath: string): Promise<CheckResult> {
  const analysisPath = join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_REPO_STRUCTURE);
  try {
    const s = await stat(analysisPath);
    const ageHours = (Date.now() - s.mtime.getTime()) / 3_600_000;
    const ageLabel = ageHours < 1 ? 'fresh' : `${ageHours.toFixed(1)}h old`;
    const status: CheckStatus = ageHours > ANALYSIS_AGE_WARNING_HOURS ? 'warn' : 'ok';
    return {
      name: 'Analysis artifacts',
      status,
      detail: `repo-structure.json exists (${ageLabel})`,
      fix: status === 'warn' ? "Run 'openlore analyze' to refresh stale analysis" : undefined,
      ...(status === 'warn'
        ? { remediation: { kind: 'analyze', label: 'openlore analyze --force' } as const }
        : {}),
    };
  } catch {
    return {
      name: 'Analysis artifacts',
      status: 'warn',
      detail: 'No analysis found — run openlore analyze first',
      fix: "Run 'openlore install' (one-command setup) or 'openlore analyze' to build the index",
      remediation: { kind: 'analyze', label: 'openlore analyze --force' },
    };
  }
}

/**
 * Corpus-size check (issue #504): walk exactly what `openlore analyze` would fingerprint
 * and compare its size with the byte budget, so a repository that would abort analyze
 * is caught here, with the paths to exclude, before anyone runs it. It costs one walk,
 * the same walk analyze starts with (which reads files up to 10 MB to count lines); it
 * does not hash content or read past the walk.
 */
export async function checkAnalysisCorpus(rootPath: string): Promise<CheckResult> {
  const name = 'Analysis corpus size';
  let config: Awaited<ReturnType<typeof readOpenLoreConfig>> = null;
  try {
    config = await readOpenLoreConfig(rootPath);
  } catch {
    // A malformed config is reported by its own check; size the default corpus.
  }
  try {
    const root = await realpath(rootPath);
    const protectedExcludePatterns = analysisGeneratedExcludes(
      root, join(root, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR), config?.openspecPath,
    );
    const walk = await walkFingerprintCorpus(root, {
      configuration: analysisConfigFingerprintInput(config?.analysis, [], [], DEFAULT_MAX_FILES, protectedExcludePatterns),
      protectedExcludePatterns,
    });
    const total = walk.files.reduce((sum, file) => sum + file.size, 0);
    const summary = `${walk.files.length} file(s), ${formatBytes(total)} selected for indexing `
      + `(cap ${formatBytes(DEFAULT_FINGERPRINT_MAX_BYTES)})`;
    if (total <= DEFAULT_FINGERPRINT_MAX_BYTES) return { name, status: 'ok', detail: summary };
    const offenders = largestCorpusPaths(walk.files, FINGERPRINT_BUDGET_TOP_OFFENDERS)
      .map(offender => `${offender.path} (${formatBytes(offender.bytes)})`);
    return {
      name,
      status: 'fail',
      detail: `${summary}: openlore analyze will stop with "fingerprint byte budget exceeded". `
        + `Largest: ${offenders.join(', ')}`,
      fix: 'Add the paths you do not want indexed to analysis.excludePatterns in .openlore/config.json',
    };
  } catch (err) {
    return { name, status: 'warn', detail: `could not size the corpus: ${(err as Error).message}` };
  }
}

/**
 * Graph-store lifecycle check (change: harden-index-store-lifecycle): a read never
 * destroys the index, so a schema-version mismatch or a quarantined (corrupt) store
 * persists until the next analyze. Surface it here with the recovery command instead of
 * leaving the user to wonder why graph tools return not-ready. Read-only: opens on the
 * non-destructive read path, which cannot mutate the store.
 */
async function checkGraphStore(rootPath: string): Promise<CheckResult> {
  const analysisDir = join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
  if (!EdgeStore.exists(analysisDir)) {
    return { name: 'Graph store', status: 'ok', detail: 'No graph index yet (build with openlore analyze)' };
  }
  const fixHint = "Run 'openlore analyze' to rebuild the graph index";
  const remediation = { kind: 'analyze', label: 'openlore analyze --force' } as const;
  let fault;
  try {
    const store = EdgeStore.open(EdgeStore.dbPath(analysisDir));
    fault = store.notReady;
    store.close();
  } catch (err) {
    return {
      name: 'Graph store',
      status: 'warn',
      detail: `graph index could not be opened (${err instanceof Error ? err.message : String(err)})`,
      fix: fixHint,
      remediation,
    };
  }
  if (fault) {
    return {
      name: 'Graph store',
      status: 'warn',
      detail:
        fault.reason === 'quarantined'
          ? `graph index was corrupt and quarantined${fault.quarantinePath ? ` to ${fault.quarantinePath}` : ''} — rebuild needed`
          : `graph index built by a different OpenLore (on-disk schema v${fault.onDiskVersion}) — rebuild needed`,
      fix: fixHint,
      remediation,
    };
  }
  return { name: 'Graph store', status: 'ok', detail: 'graph index opens cleanly at the current schema' };
}

/**
 * Parse-health check (change: add-parse-health-boundary-disclosure): surface files that parsed with
 * errors (grammar drift, syntax errors, lossy encoding) so a degraded index isn't mistaken for a
 * genuinely small one. Absent artifact → clean (ok). A spike after a `tree-sitter-*` bump is the
 * signal this check exists to catch.
 *
 * Exclusions are read from the SAME record `analyze` reports from (change:
 * fix-analyze-native-abort-and-file-cost-budget), and via the same `describeExclusions` helper, so
 * this check cannot bless a repository whose analysis excluded files — the contradiction the
 * `EveryExcludedFileIsRecordedWithAReason` requirement exists to prevent.
 */
/** Exported for test: the exclusion-vs-degradation verdict must be pinned behaviorally. */
export async function checkParseHealth(rootPath: string): Promise<CheckResult> {
  const path = join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_PARSE_HEALTH);
  try {
    const report = JSON.parse(await readFile(path, 'utf-8')) as ParseHealthReport;
    const excluded = describeExclusions(report);
    const excludedCount = totalExcluded(report);
    // A file the analyzer NEVER PARSED (size cap, budget) must not be counted as one that "parsed
    // with errors" — it is a different cause with a different remedy, and the grammar-bump advice
    // below would send the reader after the wrong subsystem entirely.
    const degradedByParse = Math.max(0, (report.totalDegradedFiles ?? 0) - excludedCount);
    // A repo analyzed under memory pressure shed the CFG/def-use overlay (and possibly LLM
    // deep-analysis breadth) — its coverage is REDUCED even when no file parsed with errors and
    // nothing was excluded. Disclose it so doctor cannot bless a false-clean degraded index.
    const memoryReduction = describeMemoryDegradation(report.memoryDegradation);
    const scriptContainers = describeScriptContainerBoundaries(report.scriptContainers);
    if (degradedByParse === 0 && !excluded && !memoryReduction && !scriptContainers) {
      return { name: 'Parse health', status: 'ok', detail: 'no files parsed with errors' };
    }
    const langs = (report.byLanguage ?? [])
      .slice(0, 3)
      .map(l => `${l.language} (${l.degradedFiles})`)
      .join(', ');
    const parts: string[] = [];
    if (degradedByParse > 0) {
      parts.push(`${degradedByParse} file(s) parsed with errors — symbols/edges there are a lower bound: ${langs}`);
    }
    if (excluded) parts.push(`${excluded} — those files were not analyzed at all`);
    if (memoryReduction) parts.push(memoryReduction);
    if (scriptContainers) parts.push(`script-container boundary: ${scriptContainers}`);
    const fixes: string[] = [];
    if (memoryReduction) {
      fixes.push(
        'give analyze a larger heap: --max-old-space-size or OPENLORE_HEAP_MB, or OPENLORE_FORCE_MEMORY_TIER=full if it fits; then re-run analyze',
      );
    }
    if (degradedByParse > 0) {
      // Only a genuine parse degradation points at a grammar; an exclusion points at cost or size.
      fixes.push(
        'Inspect via get_language_support; if this spiked after a grammar bump, revert or re-pin the tree-sitter-* dep',
      );
    } else if (excluded) {
      fixes.push('Raise or disable the per-file bound with OPENLORE_PARSE_BUDGET_MS, or exclude the file from analysis');
    }
    if (scriptContainers) {
      fixes.push('Treat template expressions and framework macros as unanalyzed when reviewing graph conclusions');
    }
    return {
      name: 'Parse health',
      status: 'warn',
      detail: parts.join('; '),
      fix: fixes.join('; '),
    };
  } catch (err) {
    // A clean analyze writes no report — but so does a repository that was never analyzed, and a
    // report that exists and does not parse says nothing either. Reading any of the three as "no
    // files parsed with errors" blessed files that were never read at all, beside this same
    // report's own "No analysis found". Only one case is a clean parse: the report is ABSENT and
    // the analysis itself ran.
    if ((err as { code?: string } | undefined)?.code !== 'ENOENT') {
      return { name: 'Parse health', status: 'warn', detail: 'not assessed — the parse-health report could not be read', fix: 'run openlore analyze' };
    }
    const analyzed = await stat(join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR, ARTIFACT_REPO_STRUCTURE))
      .then(() => true).catch(() => false);
    return analyzed
      ? { name: 'Parse health', status: 'ok', detail: 'no files parsed with errors' }
      : { name: 'Parse health', status: 'warn', detail: 'not assessed — no analysis has been run', fix: 'run openlore analyze' };
  }
}

export async function checkOpenSpecDir(rootPath: string): Promise<CheckResult> {
  // Read the *configured* openspecPath rather than assuming the default — a
  // project may point OpenLore at docs/specs/ or another root (Spec 26 B5).
  // Confined like every other reader: an escaping value falls back to `openspec`, so doctor
  // never reports (or probes) a folder outside the project that no command would read.
  const specRoot = await configuredSpecRoot(rootPath, { readOnly: true });
  const specsDir = join(specRoot.absolute, OPENSPEC_SPECS_SUBDIR);
  const rel = `${specRootPath(specRoot.relative, OPENSPEC_SPECS_SUBDIR)}/`;
  try {
    await access(specsDir);
    return { name: 'Spec source', status: 'ok', detail: `openspec: ${rel}` };
  } catch {
    // No spec source is a supported state, not a problem to fix (change: spec-framework-neutrality).
    // A source with no code anchor is named, with what is not assessed for it (task 12.1).
    const state = await anchorOnlyState(rootPath, await readOpenLoreConfig(rootPath).catch(() => null));
    return state.found.length
      ? { name: 'Spec source', status: 'ok', detail: `${state.found.join(', ')}: spec drift, mapping and spec coverage ${anchorOnlyStateText(state)}` }
      : { name: 'Spec source', status: 'ok', detail: `none: ${anchorOnlyStateText(state)}` };
  }
}

/**
 * Claude Code loads MCP servers only from `.mcp.json` (project scope), never
 * from `.claude/settings.json`. A stale `mcpServers.openlore` in settings.json
 * (written by OpenLore <= 2.0.8) means the server silently never loads. Catch
 * that wrong-file wiring and point at the one-line fix. Returns null when there
 * is no Claude Code MCP wiring to check.
 */
async function checkMcpWiring(rootPath: string): Promise<CheckResult | null> {
  const readJson = async (rel: string): Promise<Record<string, unknown> | null> => {
    try {
      const parsed = JSON.parse(await readRegularFile(join(rootPath, rel)));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const hasOpenlore = (doc: Record<string, unknown> | null): boolean =>
    !!(doc?.mcpServers as Record<string, unknown> | undefined)?.openlore;

  const inSettings = hasOpenlore(await readJson('.claude/settings.json'));
  const inMcp = hasOpenlore(await readJson('.mcp.json'));

  if (inSettings && !inMcp) {
    return {
      name: 'MCP wiring',
      status: 'warn',
      detail: 'openlore MCP server is in .claude/settings.json, which Claude Code never reads for MCP',
      fix: "Run 'openlore install --agent claude-code --force' to move it to .mcp.json",
      remediation: { kind: 'rewire-mcp', label: 'openlore install --agent claude-code --force' },
    };
  }
  if (inSettings && inMcp) {
    return {
      name: 'MCP wiring',
      status: 'warn',
      detail: 'stale openlore entry still in .claude/settings.json (Claude Code reads .mcp.json)',
      fix: "Run 'openlore install --agent claude-code --force' to remove the stale entry",
      remediation: { kind: 'rewire-mcp', label: 'openlore install --agent claude-code --force' },
    };
  }
  if (inMcp) {
    // Since fix-windows-console-flash-from-npx-shim the entry names an ABSOLUTE launcher
    // (this Node binary, this build's CLI) instead of `npx`, which resolved afresh every
    // time. That removes a console window per agent turn on Windows and a resolution hop
    // everywhere — at the cost of a path that a moved install, an uninstalled global, or a
    // removed Node version can invalidate. Without this check the only symptom is a hook
    // that fails silently on every turn.
    const missing = await missingLauncherPaths(
      (await readJson('.mcp.json'))?.mcpServers as Record<string, unknown> | undefined,
    );
    if (missing.length > 0) {
      return {
        name: 'MCP wiring',
        status: 'warn',
        detail: `.mcp.json points at a launcher that no longer exists: ${missing.join(', ')}`,
        fix: "Run 'openlore install --agent claude-code --force' to re-wire it to this install",
        remediation: { kind: 'rewire-mcp', label: 'openlore install --agent claude-code --force' },
      };
    }
    return { name: 'MCP wiring', status: 'ok', detail: '.mcp.json registers the openlore MCP server' };
  }
  return null;
}

/**
 * Agent-loop hooks in Claude Code settings (change: hook-reliability, task 8.3): a hook whose
 * runtime file is gone, and an event that runs two different OpenLore commands for one step.
 * Null when no OpenLore hook is wired.
 */
export async function checkAgentHooks(rootPath: string, home: string): Promise<CheckResult | null> {
  const { assessHookWiring, claudeSettingsFiles } = await import('../install/hook-wiring-health.js');
  const health = await assessHookWiring(claudeSettingsFiles(rootPath, home));
  if (!health.hooks.length) return null;
  const problems: string[] = [];
  if (health.missing.length) {
    const paths = [...new Set(health.missing.map(m => m.path))];
    // A guarded command (install writes one since hook-reliability) skips itself; an older,
    // unguarded one fails on every event. Say which, so the message is true.
    const guarded = (command: string) => /^\s*(\[ -f |command -v npx )/.test(command);
    const hooks = [...new Set(health.missing.map(m => m.hook))];
    const failing = hooks.filter(h => !guarded(h.command)).length;
    const effect = failing === hooks.length
      ? 'so they fail on every event'
      : failing === 0
        ? 'so they do nothing: each skips itself'
        : `so ${failing} fail on every event and ${hooks.length - failing} skip themselves`;
    problems.push(`${hooks.length} hook command(s) name a runtime that no longer exists (${paths.join(', ')}), ${effect}`);
  }
  for (const d of health.duplicates) {
    // Claude Code runs an identical command once: group the entries by command.
    const byCommand = new Map<string, string[]>();
    for (const h of d.hooks) byCommand.set(h.command, [...(byCommand.get(h.command) ?? []), `${h.file}${h.marked ? '' : ' [not marked by openlore install]'}`]);
    problems.push(`${d.event} runs \`${d.step}\` ${byCommand.size} times, once per distinct command: ${[...byCommand].map(([command, files]) => `${command} (in ${files.join(', ')})`).join('; ')}`);
  }
  if (!problems.length) {
    return { name: 'Agent hooks', status: 'ok', detail: `${health.hooks.length} OpenLore hook command(s) wired; each runtime exists and no step runs twice` };
  }
  return {
    name: 'Agent hooks',
    status: 'warn',
    detail: problems.join('. '),
    fix: health.missing.length && !health.duplicates.length
      ? "Run 'openlore install' to re-wire the hooks to this install"
      : "Run 'openlore install' here, then remove the extra OpenLore hook entries from the files named above; keep one per step",
  };
}

/** Every distinct `openlore` the PATH resolves to, first match first. */
async function openloreInstallsOnPath(pathValue: string, platform: NodeJS.Platform): Promise<string[]> {
  const names = platform === 'win32' ? ['openlore.cmd', 'openlore.exe'] : ['openlore'];
  const installs: string[] = [];
  for (const dir of pathValue.split(platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const name of names) {
      try {
        const resolved = await realpath(join(dir, name));
        if (!installs.includes(resolved)) installs.push(resolved);
        break;
      } catch { /* not in this directory */ }
    }
  }
  return installs;
}

/**
 * Install health: the two faults that leave a user on a broken or old OpenLore with no
 * message from the tool. (1) The user-scope MCP entry names a launcher that no longer
 * exists (a removed Node version, an uninstalled global) — repaired by re-wiring.
 * (2) More than one install is on PATH, so an upgrade of one leaves the other running —
 * reported only, because removing a package is the user's decision.
 */
export async function checkInstallHealth(
  home: string,
  pathValue: string,
  platform: NodeJS.Platform = process.platform,
): Promise<CheckResult> {
  let servers: Record<string, unknown> | undefined;
  try {
    const doc = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')) as Record<string, unknown>;
    servers = doc?.mcpServers as Record<string, unknown> | undefined;
  } catch { /* no user-scope wiring to check */ }
  const missing = await missingLauncherPaths(servers);
  const installs = await openloreInstallsOnPath(pathValue, platform);

  const problems: string[] = [];
  const fixes: string[] = [];
  if (missing.length > 0) {
    problems.push(`~/.claude.json points at a launcher that no longer exists: ${missing.join(', ')}`);
    fixes.push("Run 'openlore install --agent claude-code --force' to re-wire it to this install");
  }
  if (installs.length > 1) {
    problems.push(`${installs.length} openlore installs are on PATH (the first one runs): ${installs.join(', ')}`);
    fixes.push('Remove the install you do not use, so an upgrade cannot leave an old version first on PATH');
  }
  if (problems.length === 0) {
    return { name: 'Install health', status: 'ok', detail: 'no duplicate install on PATH; no stale user-scope launcher' };
  }
  return {
    name: 'Install health',
    status: 'warn',
    detail: problems.join('; '),
    fix: fixes.join('. '),
    ...(missing.length > 0
      ? { remediation: { kind: 'rewire-mcp', label: 'openlore install --agent claude-code --force' } as const }
      : {}),
  };
}

/** The `openlore install` user-scope write, without the index build (change: upgrade-repo-only-wiring). */
const REWIRE_USER_SCOPE = { kind: 'rewire-user-scope', label: 'openlore install --user-only' } as const;

/**
 * User-scope wiring (change: upgrade-repo-only-wiring): a repository wired before
 * user scope shipped keeps working, so nothing told its user that new repositories
 * and worktrees get no OpenLore at all. Returns null when neither scope is wired.
 *
 * A user-scope launcher that no longer exists is Install health's finding; this check
 * names it as outdated and carries the same remediation, so `--fix` runs it once.
 */
export async function checkUserScopeWiring(
  rootPath: string,
  home: string,
  currentEntry: string | null = openloreCliEntry(),
): Promise<CheckResult | null> {
  const wiring = await assessWiring(rootPath, home, currentEntry);
  const name = 'User-scope wiring';
  if (wiring.scope === 'none') return null;
  if (wiring.scope === 'repo only') {
    return {
      name,
      status: 'warn',
      detail: `only this repository is wired (${wiring.repoFiles.join(', ')}); `
        + 'new repositories and worktrees will not reach OpenLore',
      fix: "Run 'openlore doctor --fix' to wire the user scope",
      remediation: REWIRE_USER_SCOPE,
    };
  }
  if (wiring.userOutdated === 'missing-launcher') {
    return {
      name,
      status: 'warn',
      detail: '~/.claude.json wiring is outdated: its launcher no longer exists (see Install health)',
      fix: "Run 'openlore doctor --fix' to re-wire it to this install",
      remediation: { kind: 'rewire-mcp', label: 'openlore install --agent claude-code --force' },
    };
  }
  if (wiring.userOutdated === 'npx') {
    return {
      name,
      status: 'warn',
      detail: '~/.claude.json wiring is outdated: it launches OpenLore through npx, which this install no longer writes',
      fix: "Run 'openlore doctor --fix' to re-wire the user scope",
      remediation: REWIRE_USER_SCOPE,
    };
  }
  return { name, status: 'ok', detail: 'user scope is wired; every repository and worktree reaches OpenLore' };
}

/**
 * Plugin wiring (change: ship-claude-code-plugin, task 2.3): the Claude Code plugin beside the
 * wiring `openlore install` wrote. The plugin keeps its hooks silent then, but both MCP servers
 * start, and the user runs two installs that can differ in version. Null when the plugin is not
 * installed for this repository, or is turned off. Removing either one is the user's choice, so
 * there is no `--fix` remediation.
 */
export async function checkPluginDoubleWiring(rootPath: string, home: string): Promise<CheckResult | null> {
  const name = 'Plugin wiring';
  const plugin = assessPluginInstall(rootPath, home);
  if (plugin.state === 'absent' || plugin.state === 'disabled') return null;
  const cli = await assessCliWiring(rootPath, home);
  if (cli.hookFiles.length + cli.mcpFiles.length === 0) {
    // With no CLI wiring there is no double wiring, whatever an unread registry holds.
    return plugin.state === 'installed'
      ? { name, status: 'warn', detail: "legacy Claude Code plugin installed; migrate to the shared installer", fix: "Run 'openlore install', then 'claude plugin uninstall openlore@openlore'" }
      : null;
  }
  if (plugin.state === 'not-assessed') {
    return { name, status: 'warn', detail: `not assessed — ${plugin.reason}` };
  }
  const where = [
    ...(cli.hookFiles.length ? [`hooks in ${cli.hookFiles.join(', ')}`] : []),
    ...(cli.mcpFiles.length ? [`MCP server in ${cli.mcpFiles.join(', ')}`] : []),
  ].join('; ');
  const effect = [
    ...(cli.hookFiles.length ? ['the plugin keeps its own hooks silent'] : []),
    ...(cli.mcpFiles.length ? ['two OpenLore MCP servers start'] : []),
  ].join(', and ');
  return {
    name,
    status: 'warn',
    detail: `the Claude Code plugin and 'openlore install' wiring are both present (${where}): ${effect}`,
    fix: "Run 'claude plugin uninstall openlore@openlore' to remove the legacy plugin and keep the shared install",
  };
}

/**
 * Hook state (change: serve-every-client-from-one-core, task 4.2): each client's installed hook
 * moments as seen to run, not seen, or (Codex) to be reviewed again because the command changed.
 * Installed is not running, so a client with no run seen is never reported as working. Null when
 * no hook is installed here, or this is not an OpenLore project, where a hook records nothing.
 */
export async function checkHookState(rootPath: string, home: string): Promise<CheckResult | null> {
  const { claudeSettingsFiles, wiredOpenloreSteps } = await import('../install/hook-wiring-health.js');
  const { readCodexLoopHooks } = await import('../install/adapters/codex.js');
  const { readHookRuns } = await import('../../core/services/hook-health.js');
  const { isOpenloreProject } = await import('../../utils/project-root.js');
  const { clientHookState, codexCommandChangedAt, describeHookState, momentOfStep, readCodexHookCommands } = await import('../../core/services/hook-state.js');
  // No OpenLore project here: a hook finds no project to record its run in.
  if (!isOpenloreProject(rootPath)) return null;
  const claude = [...wiredOpenloreSteps(claudeSettingsFiles(rootPath, home))].flatMap(step => momentOfStep(step) ?? []);
  const codex = await readCodexLoopHooks(rootPath);
  const { geminiHookMoments } = await import('../install/adapters/gemini.js');
  const gemini = [...new Set([...(await geminiHookMoments(rootPath)), ...(await geminiHookMoments(home))])];
  if (!claude.length && !codex?.hooks.length && !gemini.length) return null;
  const runs = readHookRuns(rootPath);
  const recorded = readCodexHookCommands(rootPath);
  const changedAt = new Map((codex?.hooks ?? []).flatMap(h => {
    const at = codexCommandChangedAt(h.command, recorded[h.moment], codex!.mtimeMs);
    return at === undefined ? [] : [[h.moment, at] as const];
  }));
  return {
    name: 'Hook state',
    ...describeHookState(
      [clientHookState('claude-code', claude, runs), clientHookState('codex', (codex?.hooks ?? []).map(h => h.moment), runs, changedAt), clientHookState('gemini', gemini.flatMap(m => momentOfStep(m === 'prompt-submitted' ? 'orient --inject' : `hook ${m}`) ?? []), runs)],
      new Set(runs.filter(r => !r.harness).map(r => r.moment)),
    ),
  };
}

const CLI_PROVIDERS: Record<string, () => string> = {
  'claude-code': () => 'claude',
  'codex-cli': () => process.env.CODEX_CLI ?? 'codex',
  'gemini-cli': () => process.env.GEMINI_CLI ?? 'gemini',
  'antigravity-cli': () => process.env.ANTIGRAVITY_CLI ?? 'agy',
  'cursor-agent': () => process.env.CURSOR_AGENT_CLI ?? 'cursor-agent',
  'mistral-vibe': () => process.env.MISTRAL_VIBE_CLI ?? 'vibe',
};

const DOCTOR_TIMEOUT_MS = 10_000;

async function checkLLMConnection(rootPath: string): Promise<CheckResult> {
  let config;
  try { config = await readOpenLoreConfig(rootPath); } catch { /* no config */ }

  const gen = config?.generation;

  // Detect provider (mirrors generate.ts logic)
  const resolved = resolveGenerationProvider(config ?? undefined);
  const configuredProvider = process.env.OPENLORE_GENERATION_PROVIDER ?? gen?.provider;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  const openaiCompatKey = process.env.OPENAI_COMPAT_API_KEY;
  const compatBase = compatibleEndpoint().baseUrl;
  const envDetectedProvider = compatBase ? 'openai-compat' : anthropicKey ? 'anthropic'
    : geminiKey ? 'gemini'
    : openaiCompatKey ? 'openai-compat'
    : 'openai';
  const provider = resolved?.provider ?? configuredProvider ?? envDetectedProvider;
  // Nothing asks for an LLM (no provider configured, no provider key set): that is the normal state
  // of a fresh repository, not a problem. Only `openlore generate` uses one (trust bar).
  if (!configuredProvider && !anthropicKey && !geminiKey && !openaiCompatKey && !process.env.OPENAI_API_KEY && !compatBase) {
    return { name: 'LLM connection', status: 'ok', detail: 'not set up (optional: only `openlore generate` uses an LLM)' };
  }

  const defaultModels: Record<string, string> = {
    anthropic: DEFAULT_ANTHROPIC_MODEL,
    gemini: DEFAULT_GEMINI_MODEL,
    'openai-compat': DEFAULT_OPENAI_COMPAT_MODEL,
    copilot: DEFAULT_COPILOT_MODEL,
    openai: DEFAULT_OPENAI_MODEL,
    'claude-code': 'claude-code',
    'codex-cli': 'codex-cli',
    'mistral-vibe': 'mistral-vibe',
    'gemini-cli': 'gemini-cli',
    'antigravity-cli': 'antigravity-cli',
    'cursor-agent': 'cursor-agent',
  };
  const model = resolved?.model ?? gen?.model ?? defaultModels[provider] ?? provider;

  // CLI-based providers: just check binary availability
  if (provider in CLI_PROVIDERS) {
    const bin = CLI_PROVIDERS[provider]();
    try {
      await execFileAsync(bin, ['--version'], { cwd: rootPath });
      return { name: 'LLM connection', status: 'ok', detail: `${provider} · ${bin} CLI detected` };
    } catch {
      return {
        name: 'LLM connection',
        status: 'warn',
        detail: `${provider} · '${bin}' not found on PATH`,
        fix: `Optional — only 'openlore generate' needs an LLM. Install the ${bin} CLI to enable it`,
      };
    }
  }

  // A repo-supplied TLS opt-out is refused here as it is on every other LLM path:
  // `doctor` runs against a clone just like `generate` does.
  const sslVerify = resolveTrustedSslVerify(undefined, config?.llm?.sslVerify);
  rejectRepoConfiguredTlsOptOut('generation.skipSslVerify', gen?.skipSslVerify);

  const baseUrl = provider === 'openai-compat'
    ? resolved?.openaiCompatBaseUrl ?? resolveTrustedCompatBase(
        compatBase,
        gen?.openaiCompatBaseUrl,
      )
    : undefined;

  let llm;
  try {
    llm = createLLMService({
      projectRoot: rootPath,
      provider: provider as ProviderName,
      model,
      openaiCompatBaseUrl: baseUrl,
      sslVerify,
      timeout: DOCTOR_TIMEOUT_MS,
      disableResponseFormat: gen?.disableResponseFormat,
    });
  } catch (err) {
    return {
      name: 'LLM connection',
      status: 'warn',
      detail: `${provider} · ${(err as Error).message}`,
      fix: 'Optional — set the provider API key only if you use \'openlore generate\'',
    };
  }

  const t0 = Date.now();
  try {
    const result = await llm.complete({ systemPrompt: 'Reply with one word.', userPrompt: 'ping', maxTokens: 5 });
    const ms = Date.now() - t0;
    return {
      name: 'LLM connection',
      status: 'ok',
      detail: `${provider} · ${result.model ?? model} · ${ms}ms`,
    };
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = (err as Error).message ?? String(err);
    return {
      name: 'LLM connection',
      status: 'warn',
      detail: `${provider} · ${msg} (${ms}ms)`,
      fix: 'Optional — needed only for \'openlore generate\'. Check API key, base URL, and connectivity',
    };
  }
}

/**
 * What retrieval this repository actually SERVES — read off the index, not off the
 * configuration and not off the endpoint.
 *
 * `Embedding connection` answers a different question ("can I reach the endpoint"), and
 * on 2026-09-20 it answered it correctly — `✓ … 384 dims · 1952ms` — while every query
 * in this repository and in a second one had been served from a vectorless index for
 * days. Two questions, two lines, two verdicts (spec `cli`
 * DoctorReportsTheRetrievalModeActuallyServed).
 */
export async function checkRetrievalMode(rootPath: string): Promise<CheckResult> {
  let config: OpenLoreConfig | null = null;
  // An unreadable config is NOT "no provider configured": saying so would repeat the
  // exact silence this check exists to remove. The config check owns that verdict; this
  // one states that it could not tell, and stops.
  let configUnreadable = false;
  try { config = await readOpenLoreConfig(rootPath); } catch { configUnreadable = true; }
  const analysisDir = join(rootPath, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);

  if (configUnreadable) {
    return {
      name: 'Retrieval mode',
      status: 'warn',
      detail: 'the configuration could not be read, so the configured provider is unknown — see the configuration check',
      fix: 'Fix .openlore/config.json (the configuration check names the problem), then re-run doctor',
    };
  }

  const configured = semanticProviderConfigured(config);
  const agreement = indexCapabilityAgreement(config, analysisDir);
  const receipt = await readIndexReceipt(analysisDir);
  const failure = receipt?.embedFailure;
  const failureDetail = failure
    ? ` Last embedding failure: ${failure.reason}${failure.endpoint ? ` (${failure.endpoint})` : ''} at ${failure.at}.`
    : '';

  if (!VectorIndex.exists(analysisDir)) {
    return {
      name: 'Retrieval mode',
      status: 'warn',
      detail: `no search index in ${OPENLORE_DIR}/${OPENLORE_ANALYSIS_SUBDIR}${failureDetail}`,
      fix: 'Run "openlore analyze" to build one',
    };
  }

  // The same resolver every query uses, so doctor cannot report a mode no search serves.
  let embedder: Embedder | null = null;
  // A resolver failure is not this check's verdict to render — the endpoint check owns
  // that — so it simply leaves the keyword default in place.
  try { embedder = await resolveEmbedder(config, analysisDir); } catch { /* keyword default */ }
  const mode = servedRetrievalMode(embedder, analysisDir);

  if (!agreement.agrees && agreement.mismatch === 'configured-but-unrealized') {
    return {
      name: 'Retrieval mode',
      status: 'warn',
      detail: `serving ${mode} — a semantic embedding provider is configured but this index carries no vectors.${failureDetail}`,
      fix: 'Run "openlore analyze --force" to rebuild the index with the configured provider',
    };
  }

  // A keyword index with nothing configured is the supported default, never a finding.
  const unconfiguredDetail = !backgroundSemanticAllowed(config)
    ? `serving ${mode} — keyword only, by configuration`
    : isKeywordRetrievalMode(mode)
      ? `serving ${mode} — no embedding provider configured (the first-class default); ${SEMANTIC_UPGRADE_HINT}`
      : `serving ${mode} — vectors added by a background build; opt out with embedding.provider "none"`;
  return {
    name: 'Retrieval mode',
    status: failure ? 'warn' : 'ok',
    detail: configured
      ? `serving ${mode}${failureDetail}`
      : `${unconfiguredDetail}${failureDetail}`,
    ...(failure ? { fix: 'Re-run "openlore analyze" once the embedding provider is reachable' } : {}),
  };
}

async function checkEmbeddingConnection(rootPath: string): Promise<CheckResult | null> {
  let config;
  try { config = await readOpenLoreConfig(rootPath); } catch { /* no config */ }

  const emb = config?.embedding;

  // Local provider: nothing to connect to. Confirm it's recognised (so a local
  // setup doesn't look like "no embeddings") rather than silently skipping.
  if (emb?.provider === 'local') {
    return {
      name: 'Embedding connection',
      status: 'ok',
      detail: `local on-device embedder · ${emb.model ?? 'default model'} · no endpoint/key (model cached under ~/.openlore/models)`,
    };
  }

  // Environment configuration is operator-authorized. A repository-selected remote
  // endpoint is refused here just as it is in the normal embedding path: `doctor`
  // must not become a credential-exfiltration side channel.
  const envBaseUrl = process.env.EMBED_BASE_URL;
  const baseUrl = envBaseUrl ?? refuseRepoConfiguredEndpoint(
    'embedding.baseUrl',
    emb?.baseUrl,
    'The doctor embedding check is skipped; search/orient still use BM25.',
  );
  if (!baseUrl) return null; // Embedding not configured — keyword default; skip

  // Refused, not honoured: this value comes from the analyzed repo's config.
  rejectRepoConfiguredTlsOptOut('embedding.skipSslVerify', emb?.skipSslVerify);

  // Mirror `EmbeddingService.fromEnv` exactly. When EMBED_BASE_URL is set the real
  // embedding path is env-ONLY (fromEnv wins in `resolveEmbedder` and never consults
  // the config), so preferring config values here would test a different model or key
  // than the one actually used — a doctor that reports on a setup nobody runs.
  const envConfigured = envBaseUrl != null;
  const apiKey =
    (envConfigured ? process.env.EMBED_API_KEY : emb?.apiKey ?? process.env.EMBED_API_KEY) ?? 'none';
  const model =
    (envConfigured ? process.env.EMBED_MODEL : emb?.model ?? process.env.EMBED_MODEL) ??
    'text-embedding-ada-002';
  // The operator's env opt-out is honoured (the repo's, refused above, is not). Without
  // this the check reported a certificate failure against a self-signed endpoint that
  // `openlore analyze` talks to perfectly well.
  const relaxTls = embeddingTlsRelaxed();
  const url = baseUrl.replace(/\/$/, '');

  const t0 = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DOCTOR_TIMEOUT_MS);
    // INTENTIONAL EGRESS: doctor sends a constant probe to the operator-selected endpoint or repo-selected loopback.
    // codeql[js/file-access-to-http]
    const response = await withRelaxedTls(() => fetch(`${url}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, input: 'ping' }),
      signal: controller.signal,
      // Never follow a redirect: `Authorization` is dropped on a cross-origin hop but the
      // probe would still be replayed, and a repo-selected loopback endpoint could use one
      // to point the check (and any non-standard header) at an internal host. Refuse instead.
      redirect: 'error',
    }), relaxTls).finally(() => clearTimeout(timeout));

    const ms = Date.now() - t0;
    if (!response.ok) {
      const body = (await response.text().catch(() => '')).trim() || '(empty)';
      return {
        name: 'Embedding connection',
        status: 'warn',
        detail: `HTTP ${response.status}: ${body} (${ms}ms)`,
        fix: 'Optional — search/orient fall back to BM25 without embeddings. Check the server URL, API key, and that it is running',
      };
    }
    const data = await response.json() as { data?: Array<{ embedding: number[] }> };
    const dims = data?.data?.[0]?.embedding?.length ?? '?';
    return {
      name: 'Embedding connection',
      status: 'ok',
      detail: `${url} · ${model} · ${dims} dims · ${ms}ms`,
    };
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = (err as Error).message ?? String(err);
    return {
      name: 'Embedding connection',
      status: 'warn',
      detail: `${url} · ${msg} (${ms}ms)`,
      fix: 'Optional — search/orient fall back to BM25. Start the embedding server (npm run embed:up) and check the URL',
    };
  }
}

async function checkDiskSpace(rootPath: string): Promise<CheckResult> {
  // Use df to check available space — best-effort, skip on unsupported platforms
  try {
    const { stdout } = await execFileAsync('df', ['-k', rootPath], { cwd: rootPath });
    const lines = stdout.trim().split('\n');
    const dataLine = lines[lines.length - 1];
    const parts = dataLine.trim().split(/\s+/);
    // df -k: Filesystem  1K-blocks  Used  Available  Use%  Mounted-on
    const availableKB = Number(parts[3]);
    if (isNaN(availableKB)) {
      return { name: 'Disk space', status: 'ok', detail: 'Could not parse df output' };
    }
    const availableMB = Math.round(availableKB / 1024);
    if (availableMB < MIN_DISK_SPACE_FAIL_MB) {
      return {
        name: 'Disk space',
        status: 'fail',
        detail: `Only ${availableMB} MB available`,
        fix: `Free up disk space — analysis artifacts and vector index can use ${MIN_DISK_SPACE_FAIL_MB}–${MIN_DISK_SPACE_WARN_MB} MB`,
      };
    }
    if (availableMB < MIN_DISK_SPACE_WARN_MB) {
      return {
        name: 'Disk space',
        status: 'warn',
        detail: `${availableMB} MB available (low)`,
        fix: 'Consider freeing disk space before using --embed (vector index can be large)',
      };
    }
    return { name: 'Disk space', status: 'ok', detail: `${availableMB} MB available` };
  } catch {
    return { name: 'Disk space', status: 'ok', detail: 'Check skipped (df not available)' };
  }
}

// ============================================================================
// DISPLAY
// ============================================================================

function printResult(r: CheckResult, useColor: boolean): void {
  const c = palette(useColor);
  const paint: Record<CheckStatus, (s: string) => string> = {
    ok: (s) => c.green(s),
    warn: (s) => c.yellow(s),
    fail: (s) => c.red(s),
  };
  const glyph: Record<CheckStatus, string> = { ok: '✓', warn: '⚠', fail: '✗' };

  const icon = paint[r.status](glyph[r.status]);
  console.log(`  ${icon}  ${safe(r.name).padEnd(22)} ${c.dim(safe(r.detail))}`);
  for (const finding of r.findings ?? []) {
    console.log(`       ${' '.repeat(22)} ${c.yellow(`→ ${safe(finding.subject)}: ${safe(finding.message)}`)}`);
  }
  if (r.fix) {
    console.log(`       ${' '.repeat(22)} ${c.yellow(`→ ${safe(r.fix)}`)}`);
  }
}

// ============================================================================
// COMMAND
// ============================================================================

export const doctorCommand = new Command('doctor')
  .description('Check your environment and configuration for common issues')
  .addHelpText(
    'after',
    `
Examples:
  $ openlore doctor            Run all checks (read-only)
  $ openlore doctor --json     Output results as JSON
  $ openlore doctor --fix      Apply the printed remediations (confirms each in a TTY)
  $ openlore doctor --fix --yes  Apply every remediation non-interactively

Checks performed:
  • Node.js version (>=${MIN_NODE_MAJOR_VERSION}.${MIN_NODE_MINOR_VERSION} required for node:sqlite)
  • Git repository detection
  • openlore configuration (${OPENLORE_CONFIG_REL_PATH})
  • Config schema (unknown keys, type mismatches, version skew)
  • Analysis artifacts freshness
  • Graph store lifecycle (schema mismatch / quarantined index)
  • Spec source (none is a supported state)
  • Governance corpus reference integrity
  • Injection-shaped unreviewed content (lexical advisory; never a guarantee)
  • MCP wiring (Claude Code reads .mcp.json, not .claude/settings.json)
  • User-scope wiring (a repository wired, but not every repository and worktree)
  • Plugin wiring (the Claude Code plugin and 'openlore install' wiring both present)
  • Hook state (each client's installed hooks: seen to run, not seen, or to review again)
  • LLM connection (live request with 10s timeout)
  • Embedding connection (if configured)
  • Available disk space
  • Analysis corpus size (would analyze exceed its byte budget?)
`
  )
  .option('--json', 'Output results as JSON', false)
  .option('--fix', 'Apply the remediations the checks printed (re-analyze, re-wire); TTY confirms each unless --yes', false)
  .option('--yes', 'With --fix, run every remediation non-interactively (no confirmation prompt)', false)
  .action(async (options: { json: boolean; fix: boolean; yes: boolean }) => {
    const rootPath = process.cwd();
    const useColor = process.stdout.isTTY && !options.json;

    if (!options.json) {
      logger.section('openlore doctor');
      console.log('');
    }

    const home = process.env.OPENLORE_HOME || homedir();
    const [staticChecks, mcpCheck, installCheck, userScopeCheck, llmCheck, embeddingCheck, retrievalModeCheck, agentHooksCheck, pluginCheck, hookStateCheck] = await Promise.all([
      Promise.all([
        checkNodeVersion(),
        checkGit(rootPath),
        checkHookReachability(rootPath),
        checkConfig(rootPath),
        checkConfigSchema(rootPath),
        checkAnalysis(rootPath),
        checkGraphStore(rootPath),
        checkParseHealth(rootPath),
        checkOpenSpecDir(rootPath),
        checkCorpusIntegrity(rootPath),
        checkServedContentTrust(rootPath),
        checkDiskSpace(rootPath),
        checkAnalysisCorpus(rootPath),
      ]),
      checkMcpWiring(rootPath),
      checkInstallHealth(home, process.env.PATH ?? ''),
      checkUserScopeWiring(rootPath, home),
      checkLLMConnection(rootPath),
      checkEmbeddingConnection(rootPath),
      checkRetrievalMode(rootPath),
      checkAgentHooks(rootPath, home),
      checkPluginDoubleWiring(rootPath, home),
      checkHookState(rootPath, home),
    ]);

    const unredactedChecks = [
      ...staticChecks,
      ...(mcpCheck ? [mcpCheck] : []),
      installCheck,
      ...(userScopeCheck ? [userScopeCheck] : []),
      ...(agentHooksCheck ? [agentHooksCheck] : []),
      ...(pluginCheck ? [pluginCheck] : []),
      ...(hookStateCheck ? [hookStateCheck] : []),
      llmCheck,
      ...(embeddingCheck ? [embeddingCheck] : []),
      retrievalModeCheck,
    ];
    // One shared output boundary covers human and JSON rendering. Provider error
    // bodies are attacker-controlled and may reflect the exact credential they
    // received, including test/local keys that have no recognizable token shape.
    const checks = redactDoctorResults(unredactedChecks, await knownDoctorCredentials(rootPath));

    if (options.json) {
      // Strip the internal `remediation` field so the --json contract is
      // byte-compatible with pre-`--fix` output (bare doctor stays read-only).
      console.log(jsonOutput(checks.map(({ remediation: _r, ...c }) => c)));
      // Same exit code as the human report; diagnostics go to stderr so stdout stays one JSON document.
      if (checks.some(c => c.status === 'fail')) process.exitCode = 1;
      if (options.fix) {
        logger.error("--fix is not applied with --json: nothing was changed. Run 'openlore doctor --fix' without --json.");
        process.exitCode = 1;
      }
      return;
    }

    for (const result of checks) {
      printResult(result, useColor);
    }

    console.log('');

    const failures = checks.filter(c => c.status === 'fail');
    const warnings = checks.filter(c => c.status === 'warn');

    if (failures.length > 0) {
      const warnSuffix = warnings.length > 0 ? `, ${warnings.length} warning(s)` : '';
      logger.error(`${failures.length} check(s) failed${warnSuffix} — fix the failures above before proceeding`);
      process.exitCode = 1;
    } else if (warnings.length > 0) {
      // Summarize the checks that actually warned, not a hardcoded assumption
      // (a staleness warning must not read as "LLM/embeddings may be limited").
      const warned = warnings.map(w => w.name).join(', ');
      logger.warning(`${warnings.length} warning(s): ${warned} — see the details above`);
    } else {
      logger.success('All checks passed!');
    }
    console.log('');

    // --fix: execute exactly the remediations the read-only checks surfaced above,
    // nothing a check did not print (change: make-index-self-healing). Bare doctor
    // never reaches here, so its output is unchanged.
    if (options.fix) {
      await applyRemediations(rootPath, checks, options.yes);
    }
  });

/** Ask one yes/no question on a TTY. Resolves false when no TTY is attached. */
async function confirmTty(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

/** Run the single in-process action a remediation maps to. Returns a status line. Exported for tests. */
export async function runRemediation(rootPath: string, r: Remediation): Promise<string> {
  switch (r.kind) {
    case 'analyze': {
      const { openloreAnalyze } = await import('../../api/analyze.js');
      // `reExtract` too, so this runs exactly the `analyze --force` it printed. This is the
      // operator's repair path: if the graph is wrong BECAUSE the extraction cache is wrong,
      // a run that reuses that cache cannot fix it (change: optimize-hash-keyed-analyze).
      await openloreAnalyze({ rootPath, force: true, reExtract: true });
      return 'analysis rebuilt';
    }
    case 'rewire-mcp': {
      const { runInstall } = await import('../install/index.js');
      // Re-wire only — do NOT also re-analyze here (that is the 'analyze'
      // remediation's job, run separately if its own check surfaced it).
      await runInstall({ agent: 'claude-code', force: true, analyze: false, cwd: rootPath });
      return 'MCP wiring re-written (user scope and this repository)';
    }
    case 'rewire-user-scope': {
      const { runInstall } = await import('../install/index.js');
      // Exactly the printed `openlore install --user-only`: no repository file, git
      // hook, or index is touched. No --force, so a hand-edited block is reported,
      // never overwritten.
      const code = await runInstall({ userOnly: true, cwd: rootPath });
      if (code !== 0) throw new Error(`openlore install exited with code ${code}`);
      return 'user scope wired';
    }
  }
}

/**
 * The deduped set of remediations `--fix` will run: only non-ok checks that
 * surfaced a machine-readable remediation, each action at most once (two checks
 * may both print "re-analyze"). Pure and exported so the "fixes exactly what it
 * printed, nothing else" contract is unit-testable without executing anything.
 */
export function planRemediations(
  checks: CheckResult[],
): Array<{ check: CheckResult; remediation: Remediation }> {
  const seen = new Set<string>();
  const queue: Array<{ check: CheckResult; remediation: Remediation }> = [];
  for (const c of checks) {
    if (c.status === 'ok' || !c.remediation) continue;
    if (seen.has(c.remediation.label)) continue;
    seen.add(c.remediation.label);
    queue.push({ check: c, remediation: c.remediation });
  }
  return queue;
}

/**
 * Execute the remediations attached to non-ok checks, one confirmation per mutating
 * action in a TTY (or all of them with --yes). Deduplicates repeated actions (two
 * checks may both print "re-analyze") so each runs at most once. Re-run bare doctor
 * afterward to confirm.
 */
async function applyRemediations(rootPath: string, checks: CheckResult[], yes: boolean): Promise<void> {
  const queue = planRemediations(checks);
  if (queue.length === 0) {
    logger.info('doctor --fix', 'Nothing to fix — no check surfaced an automatic remediation.');
    return;
  }

  logger.section('openlore doctor --fix');
  let applied = 0;
  let skipped = 0;
  for (const { check, remediation } of queue) {
    const proceed = yes
      ? true
      : await confirmTty(`Fix "${check.name}" — run \`${remediation.label}\`?`);
    if (!proceed) {
      skipped++;
      if (!process.stdin.isTTY && !yes) {
        logger.warning(`Skipped "${check.name}" — re-run with --yes to apply non-interactively.`);
      } else {
        logger.info('Skipped', check.name);
      }
      continue;
    }
    try {
      logger.discovery(`Applying: ${remediation.label}`);
      const outcome = await runRemediation(rootPath, remediation);
      logger.success(`Fixed "${check.name}" — ${outcome}.`);
      applied++;
    } catch (err) {
      logger.error(`Could not fix "${check.name}": ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  }
  console.log('');
  logger.info('doctor --fix', `${applied} applied, ${skipped} skipped. Re-run 'openlore doctor' to confirm.`);
}
