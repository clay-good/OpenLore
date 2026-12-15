/**
 * Configuration management service
 *
 * Handles reading/writing .openlore/config.json and openspec/config.yaml
 */

import { detectOpenSpecRoot } from '../spec-sources/openspec.js';
import { YAML_QUIET } from '../analyzer/yaml-diagnostics.js';
import { dirname, join, resolve } from 'node:path';
import YAML from 'yaml';
import type { ProjectType, OpenLoreConfig } from '../../types/index.js';
import { logger } from '../../utils/logger.js';
import { colorForStderr } from '../../utils/colors.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import {
  DEFAULT_MAX_FILES,
  DEFAULT_ANTHROPIC_MODEL,
  OPENLORE_DIR,
  OPENLORE_CONFIG_FILENAME,
  OPENLORE_CONFIG_REL_PATH,
  OPENSPEC_CONFIG_FILENAME,
} from '../../constants.js';
import { fileExists } from '../../utils/command-helpers.js';
import {
  confinedMkdir, confinedWriteFile, operatorFileWriteRoot, safeJoin, type WriteRoot,
} from '../../utils/path-confinement.js';
import { readConfigObject, readLayeredConfig, readConfigObjectSync, readLayeredConfigSync } from '../../utils/config-layers.js';
import {
  validateOpenLoreConfig,
  backfillRequiredConfigDefaults,
  isFatalConfigFinding,
  CONFIG_DEFAULT_STAMP_VERSION,
  type ConfigValidationFinding,
} from './config-schema.js';
import { readRegularFile } from '../../utils/regular-file.js';

/**
 * OpenSpec config.yaml structure
 */
export interface OpenSpecConfig {
  schema?: string;
  context?: string;
  'openlore'?: {
    generatedAt?: string;
    domains?: string[];
    confidence?: number;
    sourceProject?: string;
  };
  [key: string]: unknown;
}

/**
 * Process-scoped override for the primary root's config-file location, set by the
 * CLI when the user passes an explicit global `--config <path>` (change:
 * wire-global-config-path). It is keyed to the resolved primary root so it
 * redirects ONLY that root's config file — a federation / spec-store read of a
 * different repository never matches and always resolves to the peer's own
 * `.openlore/config.json`. With no explicit `--config`, this stays null and every
 * path resolves exactly as the default.
 */
let primaryConfigOverride: { root: string; configPath: string } | null = null;

/**
 * Register the explicit config-file path for a primary root. Both arguments are
 * resolved to absolute paths so a later `resolveOpenLoreConfigPath` comparison is
 * stable regardless of how a caller spells the root (`.`, cwd, absolute).
 */
export function setPrimaryConfigPath(rootPath: string, configPath: string): void {
  primaryConfigOverride = { root: resolve(rootPath), configPath: resolve(configPath) };
}

/** Clear the primary-config override (test hook; also for a host reusing the process). */
export function clearPrimaryConfigPath(): void {
  primaryConfigOverride = null;
}

/** Retarget an explicit CLI config to the command's effective primary project root. */
export function retargetPrimaryConfigRoot(rootPath: string): () => void {
  if (!primaryConfigOverride) return () => {};
  const prior = { ...primaryConfigOverride };
  primaryConfigOverride.root = resolve(rootPath);
  return () => { primaryConfigOverride = prior; };
}

/**
 * The single source of truth for "where is this root's config file". Returns the
 * registered override ONLY when its root matches the resolved `rootPath`; otherwise
 * the default `<rootPath>/.openlore/config.json`. Every config read/write/exists
 * check — and the two direct readers outside this module — routes through here so
 * an explicit `--config` is honored uniformly.
 */
export function resolveOpenLoreConfigPath(rootPath: string, configPath?: string): string {
  const absRoot = resolve(rootPath);
  if (configPath) return resolve(absRoot, configPath);
  if (primaryConfigOverride && resolve(rootPath) === primaryConfigOverride.root) {
    return primaryConfigOverride.configPath;
  }
  return safeJoin(absRoot, join(OPENLORE_DIR, OPENLORE_CONFIG_FILENAME));
}

/**
 * Ensure directory exists, creating it if necessary
 */
async function ensureDir(root: WriteRoot, dirPath: string): Promise<void> {
  try {
    await confinedMkdir(root, dirPath, { recursive: true });
  } catch (error) {
    // Ignore if directory already exists
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
}

/**
 * Get default openlore configuration
 */
export function getDefaultConfig(projectType: ProjectType, openspecPath?: string): OpenLoreConfig {
  return {
    version: CONFIG_DEFAULT_STAMP_VERSION,
    projectType,
    // Recorded only for an OpenSpec corpus that exists or was named: no corpus is a supported
    // state, and readers default to `openspec` (change: spec-framework-neutrality, task 3.1).
    ...(openspecPath !== undefined ? { openspecPath } : {}),
    analysis: {
      maxFiles: DEFAULT_MAX_FILES,
      includePatterns: [],
      excludePatterns: [],
    },
    generation: {
      model: DEFAULT_ANTHROPIC_MODEL,
      domains: 'auto',
    },
    panicResponse: { mode: 'off' },
    createdAt: new Date().toISOString(),
    lastRun: null,
  };
}

/** Apply non-destructive compatibility defaults before schema validation. */
export function normalizeOpenLoreConfig(parsed: unknown): {
  config: unknown;
  findings: ConfigValidationFinding[];
} {
  const record = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
  const projectType = typeof record.projectType === 'string'
    ? record.projectType as ProjectType
    : 'unknown';
  // No `openspecPath` backfill: a config without one has no OpenSpec corpus recorded.
  const openspecPath = typeof record.openspecPath === 'string' ? record.openspecPath : undefined;
  return backfillRequiredConfigDefaults(parsed, getDefaultConfig(projectType, openspecPath));
}

/**
 * Per-process memory of config-validation warnings already emitted, so a hub caller
 * (`readOpenLoreConfig` has ~45 call sites) emits each finding at most once per process
 * instead of once per read (change: add-config-schema-validation).
 */
const emittedConfigWarnings = new Set<string>();

/** An existing config file parsed as JSON but is unsafe to expose as `OpenLoreConfig`. */
export class InvalidOpenLoreConfigError extends Error {
  constructor(
    public readonly configPath: string,
    public readonly findings: readonly ConfigValidationFinding[],
  ) {
    const keys = findings.map(finding => finding.key ?? finding.kind).join(', ');
    super(`Invalid ${configPath}: correct ${keys} or re-run 'openlore init' to recreate the configuration.`);
    this.name = 'InvalidOpenLoreConfigError';
  }
}

/** Test hook: clear the per-process config-validation warning dedup memory. */
export function resetConfigValidationWarnings(): void {
  emittedConfigWarnings.clear();
}

/**
 * Emit schema findings once per process. Unknown keys and version skew are advisory;
 * required-field and declared-type failures are emitted here and rejected by the read
 * boundary before the parsed object is returned.
 *
 * Emitted to STDERR (honoring the logger's quiet/noColor state), not stdout: this is a
 * ~45-caller hub read by machine-output paths — `--json` commands, `orient`, and the MCP
 * JSON-RPC stream — where a warning on stdout would corrupt the output. Humans still see
 * the diagnostic in their terminal; `openlore doctor` additionally surfaces it as a
 * structured `Config schema` finding.
 */
function emitConfigValidationWarnings(
  configPath: string,
  findings: readonly ConfigValidationFinding[],
): void {
  if (findings.length === 0) return;
  const { quiet } = logger.getOptions();
  if (quiet) return; // errors-only mode — match logger.warning's suppression
  // Through the shared color layer, which keys off STDERR's own TTY state. A
  // hand-rolled escape honoured `--no-color` but not redirection, so this was the one
  // line that wrote raw ANSI into a piped/captured stderr while every other output
  // path stripped it.
  const prefix = `${colorForStderr().yellow('[warn]')}`;
  for (const finding of findings) {
    const signature = `${configPath} ${finding.kind} ${finding.key ?? ''}`;
    if (emittedConfigWarnings.has(signature)) continue;
    emittedConfigWarnings.add(signature);
    // `finding.message` quotes the offending config text back — an unknown KEY NAME or a
    // version string read straight out of .openlore/config.json, which is repository
    // content and therefore untrusted. Unsanitized, a key named with a `\x1b[2K\r`
    // prefix erases whatever this hub already printed. `openlore doctor` wraps the same
    // findings in safe(); this was the sibling sink that did not. Only the message is
    // sanitized: `prefix` is OpenLore's own colour, whose ESC must survive.
    process.stderr.write(`${prefix} ${OPENLORE_CONFIG_REL_PATH}: ${sanitizeForTerminal(finding.message, { keepNewlines: true })}\n`);
  }
}

/**
 * Read openlore configuration from .openlore/config.json
 */
export async function readOpenLoreConfig(rootPath: string, explicitConfigPath?: string): Promise<OpenLoreConfig | null> {
  return readValidatedConfig(
    resolveOpenLoreConfigPath(rootPath, explicitConfigPath),
    () => readOpenLoreConfigData(rootPath, explicitConfigPath),
  );
}

/**
 * Read ONLY the project file, without user-wide defaults. Read-modify-write callers use
 * this so a write never copies user settings (an API key) into a repository file.
 */
export async function readProjectOpenLoreConfig(rootPath: string, explicitConfigPath?: string): Promise<OpenLoreConfig | null> {
  const configPath = resolveOpenLoreConfigPath(rootPath, explicitConfigPath);
  return readValidatedConfig(configPath, () => readConfigObject(configPath));
}

/**
 * The message for a config read that returned null. A missing file and a file that could not
 * be read are different faults: `openlore init` is the remedy only for the first one.
 */
export async function openLoreConfigUnavailableMessage(rootPath: string, explicitConfigPath?: string): Promise<string> {
  const configPath = resolveOpenLoreConfigPath(rootPath, explicitConfigPath);
  if (await fileExists(configPath)) {
    return `The openlore configuration at ${sanitizeForTerminal(configPath)} exists but could not be read. `
      + 'Correct the file (it must be a readable JSON object), then run the command again.';
  }
  return 'No openlore configuration found. Run "openlore init" first.';
}

async function readValidatedConfig(
  configPath: string,
  load: () => Promise<Record<string, unknown> | null>,
): Promise<OpenLoreConfig | null> {
  let parsed: unknown;
  try {
    parsed = await load();
  } catch (err) {
    // Stderr, like the validation warnings below: on stdout it broke the `--json` output of
    // every command that reads the config (change-status, test, digest).
    if (!logger.getOptions().quiet) {
      const prefix = `${colorForStderr().yellow('[warn]')}`;
      process.stderr.write(`${prefix} Failed to read OpenLore configuration: ${sanitizeForTerminal((err as Error).message)}\n`);
    }
    return null;
  }
  if (parsed === null) return null;
  const normalized = normalizeOpenLoreConfig(parsed);
  const validationFindings = validateOpenLoreConfig(normalized.config);
  emitConfigValidationWarnings(configPath, [...normalized.findings, ...validationFindings]);
  const fatalFindings = validationFindings.filter(isFatalConfigFinding);
  if (fatalFindings.length > 0) {
    throw new InvalidOpenLoreConfigError(configPath, fatalFindings);
  }
  return normalized.config as OpenLoreConfig;
}

/**
 * Strict config boundary for enforcement surfaces. Unlike the compatibility reader,
 * only an absent file is represented by null; unreadable, malformed, and schema-fatal
 * files throw so a configured gate cannot silently degrade to the no-policy default.
 */
export async function readOpenLoreConfigStrict(
  rootPath: string,
  explicitConfigPath?: string,
): Promise<OpenLoreConfig | null> {
  const configPath = resolveOpenLoreConfigPath(rootPath, explicitConfigPath);
  const parsed = await readOpenLoreConfigData(rootPath, explicitConfigPath);
  if (parsed === null) return null;
  const normalized = normalizeOpenLoreConfig(parsed);
  const validationFindings = validateOpenLoreConfig(normalized.config);
  emitConfigValidationWarnings(configPath, [...normalized.findings, ...validationFindings]);
  const fatalFindings = validationFindings.filter((finding) =>
    isFatalConfigFinding(finding) ||
    finding.key === 'enforcement.policy' ||
    finding.key?.startsWith('enforcement.policy.') === true,
  );
  if (fatalFindings.length > 0) throw new InvalidOpenLoreConfigError(configPath, fatalFindings);
  return normalized.config as OpenLoreConfig;
}

/** Explicit config files remain self-contained; default reads inherit user settings. */
export async function readOpenLoreConfigData(rootPath: string, explicitPath?: string): Promise<Record<string, unknown> | null> {
  const path = resolveOpenLoreConfigPath(rootPath, explicitPath);
  const hasOverride = explicitPath || (primaryConfigOverride?.root === resolve(rootPath));
  return hasOverride ? readConfigObject(path) : readLayeredConfig(
    path, getDefaultConfig('unknown') as unknown as Record<string, unknown>,
    (block, userPath) => warnWithheldCredential(path, block, userPath),
  );
}

/** Once per (project config, block) per process: config is read on every MCP request. */
const withheldCredentialWarnings = new Set<string>();

function warnWithheldCredential(projectPath: string, block: string, userPath: string): void {
  const key = `${projectPath}\u0000${block}`;
  if (withheldCredentialWarnings.has(key)) return;
  withheldCredentialWarnings.add(key);
  // STDERR, like emitConfigValidationWarnings: this hub is read by --json and hook paths.
  if (logger.getOptions().quiet) return;
  const prefix = `${colorForStderr().yellow('[warn]')}`;
  const message = `${block}.apiKey from ${userPath} is not used here: ${projectPath} sets its own ${block} endpoint, ` +
    'and a repository may not choose where your key is sent. Use the same endpoint as your user ' +
    `config, or remove the endpoint from the project's ${block} block.`;
  process.stderr.write(`${prefix} ${sanitizeForTerminal(message)}\n`);
}

/** Synchronous counterpart for availability-only background auto-init checks. */
export function readOpenLoreConfigDataSync(rootPath: string): Record<string, unknown> | null {
  const path = resolveOpenLoreConfigPath(rootPath);
  return primaryConfigOverride?.root === resolve(rootPath) ? readConfigObjectSync(path) : readLayeredConfigSync(path);
}

/**
 * Write openlore configuration to .openlore/config.json
 */
export async function writeOpenLoreConfig(
  rootPath: string,
  config: OpenLoreConfig,
  explicitConfigPath?: string,
): Promise<void> {
  const configPath = resolveOpenLoreConfigPath(rootPath, explicitConfigPath);

  const root = operatorFileWriteRoot(rootPath, configPath);
  await ensureDir(root, dirname(configPath));
  await confinedWriteFile(root, configPath, JSON.stringify(config, null, 2) + '\n');
}

/**
 * Check if openlore config already exists
 */
export async function openloreConfigExists(rootPath: string, configPath?: string): Promise<boolean> {
  return fileExists(resolveOpenLoreConfigPath(rootPath, configPath));
}

/**
 * Read OpenSpec config.yaml if it exists
 */
export async function readOpenSpecConfig(openspecPath: string): Promise<OpenSpecConfig | null> {
  const configPath = join(openspecPath, OPENSPEC_CONFIG_FILENAME);
  let content: string;
  try {
    content = await readRegularFile(configPath);
  } catch {
    return null; // File doesn't exist — normal case before generate
  }
  try {
    return YAML.parse(content, { ...YAML_QUIET }) as OpenSpecConfig;
  } catch (err) {
    logger.warning(`Failed to parse ${configPath}: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Write OpenSpec config.yaml
 */
export async function writeOpenSpecConfig(
  openspecPath: string,
  config: OpenSpecConfig
): Promise<void> {
  const configPath = join(openspecPath, OPENSPEC_CONFIG_FILENAME);

  const root = dirname(resolve(openspecPath));
  await ensureDir(root, openspecPath);
  await confinedWriteFile(root, configPath, YAML.stringify(config));
}

/**
 * Check if openspec directory exists
 */
export async function openspecDirExists(openspecPath: string): Promise<boolean> {
  return fileExists(openspecPath);
}

/**
 * Check if openspec/config.yaml exists
 */
export async function openspecConfigExists(openspecPath: string): Promise<boolean> {
  return fileExists(join(openspecPath, OPENSPEC_CONFIG_FILENAME));
}

/**
 * Create minimal OpenSpec directory structure
 */
export async function createOpenSpecStructure(openspecPath: string): Promise<void> {
  const root = dirname(resolve(openspecPath));
  await ensureDir(root, openspecPath);
  await ensureDir(root, join(openspecPath, 'specs'));
}

/** A spec directory discovered on disk before `init` decides where to point. */
export interface DetectedSpecDir {
  /** openspec-root, relative to the project root (config `openspecPath`). */
  root: string;
  /** The `<root>/specs` directory, relative to the project root. */
  specsRel: string;
  /** Count of `*.md` files found beneath the specs dir. */
  count: number;
}

/**
 * Detect an existing specs directory so `init` does not create an empty
 * `openspec/` blind to specs that already live in `docs/specs/` or `specs/`
 * (Spec 26 B5). Candidate openspec-roots are scanned in priority order; the
 * first whose `<root>/specs` contains at least one `*.md` wins. Returns null
 * when nothing is found.
 */
export async function detectExistingSpecDir(rootPath: string): Promise<DetectedSpecDir | null> {
  // The OpenSpec source owns detection: a bare `specs/` or `docs/specs` with no
  // `### Requirement:` heading is not OpenSpec (it is Spec Kit's layout), so it is not
  // pointed at (change: spec-framework-neutrality, task 4.2).
  return detectOpenSpecRoot(rootPath);
}

/**
 * Merge existing OpenSpec config with openlore metadata
 */
export function mergeOpenSpecConfig(
  existing: OpenSpecConfig | null,
  openloreMeta: OpenSpecConfig['openlore']
): OpenSpecConfig {
  if (existing) {
    return {
      ...existing,
      'openlore': {
        ...existing['openlore'],
        ...openloreMeta,
      },
    };
  }

  return {
    schema: 'spec-driven',
    context: '',
    'openlore': openloreMeta,
  };
}
