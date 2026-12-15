/**
 * Tests for MCP handler shared utilities:
 *   - validateDirectory
 *   - sanitizeMcpError
 *   - readCachedContext
 *   - isCacheFresh
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { vi } from 'vitest';
import {
  validateDirectory,
  sanitizeMcpError,
  safeJoin,
  readCachedContext,
  isCacheFresh,
  isAnalysisCacheFresh,
  computeProjectFingerprint,
  fingerprintBudgetExceededMessage,
  largestCorpusPaths,
  fingerprintHashOfConfiguration,
  loadMappingIndex,
  clearMappingCache,
  specsForFile,
  functionsForDomain,
  notReadyResult,
  isErrorResult,
} from './utils.js';
import { EdgeStore } from '../edge-store.js';
import { logger } from '../../../utils/logger.js';
import { publishGeneration, REQUIRED_ANALYSIS_ARTIFACTS } from '../../runtime/analysis-generation.js';
import {
  OPENLORE_DIR,
  OPENLORE_ANALYSIS_SUBDIR,
  ARTIFACT_LLM_CONTEXT,
  ARTIFACT_FINGERPRINT,
  ANALYSIS_STALE_THRESHOLD_MS,
} from '../../../constants.js';

// ============================================================================
// validateDirectory
// ============================================================================

describe('validateDirectory', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-utils-test-'));
  });

  it('resolves and returns the absolute path for an existing directory', async () => {
    const result = await validateDirectory(tmpDir);
    expect(result).toBe(tmpDir);
  });

  it('throws when the path does not exist', async () => {
    await expect(validateDirectory(join(tmpDir, 'nonexistent'))).rejects.toThrow('Directory not found');
  });

  it('throws when the path is a file, not a directory', async () => {
    const filePath = join(tmpDir, 'file.txt');
    await writeFile(filePath, 'hello', 'utf-8');
    await expect(validateDirectory(filePath)).rejects.toThrow('Not a directory');
  });

  it('throws when directory parameter is empty string', async () => {
    await expect(validateDirectory('')).rejects.toThrow('directory parameter is required');
  });

  it('resolves a relative path to absolute', async () => {
    // Use process.cwd() which is definitely a valid directory
    const result = await validateDirectory('.');
    expect(result).toBe(process.cwd());
  });
});

// ============================================================================
// validateDirectory Logging
// ============================================================================

describe('validateDirectory logging', () => {
  let tmpDir: string;
  let debugSpy: ReturnType<typeof vi.spyOn>;
  let successSpy: ReturnType<typeof vi.spyOn>;
  let warningSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-utils-logging-test-'));
    debugSpy = vi.spyOn(logger, 'debug');
    successSpy = vi.spyOn(logger, 'success');
    warningSpy = vi.spyOn(logger, 'warning');
    errorSpy = vi.spyOn(logger, 'error');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs debug message on function entry', async () => {
    await validateDirectory(tmpDir);
    expect(debugSpy).toHaveBeenCalledWith(`Validating directory: ${tmpDir}`);
  });

  it('logs debug message for resolved path', async () => {
    await validateDirectory(tmpDir);
    expect(debugSpy).toHaveBeenCalledWith(`Resolved directory path: ${tmpDir}`);
  });

  it('logs the successful validation at debug level, never as a success line', async () => {
    await validateDirectory(tmpDir);
    expect(debugSpy).toHaveBeenCalledWith(`Successfully validated directory: ${tmpDir}`);
    expect(successSpy).not.toHaveBeenCalled();
  });

  it('writes nothing to stdout on a successful validation in the default (non-verbose) mode', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await validateDirectory(tmpDir);
    expect(logSpy.mock.calls.map(c => String(c[0])).join('\n')).not.toContain('Successfully validated directory');
  });

  it('logs warning message on invalid input', async () => {
    await expect(validateDirectory('')).rejects.toThrow('directory parameter is required');
    expect(warningSpy).toHaveBeenCalledWith(expect.stringContaining('directory parameter is required'));
  });

  it('logs error message when directory not found', async () => {
    await expect(validateDirectory(join(tmpDir, 'nonexistent'))).rejects.toThrow('Directory not found');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Directory not found'));
  });

  it('logs error message when path is not a directory', async () => {
    const filePath = join(tmpDir, 'file.txt');
    await writeFile(filePath, 'hello', 'utf-8');
    await expect(validateDirectory(filePath)).rejects.toThrow('Not a directory');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Not a directory'));
  });
});

// ============================================================================
// sanitizeMcpError
// ============================================================================

describe('sanitizeMcpError', () => {
  it('redacts Anthropic API keys (sk-ant-...)', () => {
    const msg = 'Failed: sk-ant-api03-AbCdEfGhIjKlMnOpQrSt-extra12345';
    expect(sanitizeMcpError(new Error(msg))).toContain('[REDACTED]');
    expect(sanitizeMcpError(new Error(msg))).not.toContain('sk-ant-api03-AbCdEfGhIjKlMnOpQrSt');
  });

  it('redacts OpenAI API keys (sk-...)', () => {
    const msg = 'Request failed: sk-ABCDE12345FGHIJ67890klmno';
    expect(sanitizeMcpError(new Error(msg))).toContain('[REDACTED]');
    expect(sanitizeMcpError(new Error(msg))).not.toContain('sk-ABCDE12345FGHIJ67890klmno');
  });

  it('redacts Bearer tokens', () => {
    const msg = 'Unauthorized: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abc';
    expect(sanitizeMcpError(new Error(msg))).toContain('Bearer [REDACTED]');
  });

  it('redacts api_key values', () => {
    const msg = 'Error: api_key=supersecretkey123';
    expect(sanitizeMcpError(new Error(msg))).toContain('[REDACTED]');
  });

  it('does NOT redact short strings that look like keys but are too short', () => {
    // sk-ant- keys need 10+ chars after the prefix
    const msg = 'sk-ant-abc';
    const result = sanitizeMcpError(new Error(msg));
    // Short key should not trigger redaction (length < 10 after prefix)
    expect(result).not.toContain('[REDACTED]');
  });

  it('accepts plain string errors', () => {
    const result = sanitizeMcpError('plain error message');
    expect(result).toBe('plain error message');
  });

  it('accepts non-Error objects', () => {
    const result = sanitizeMcpError({ toString: () => 'object error' });
    expect(result).toContain('object error');
  });

  it('leaves messages without secrets unchanged', () => {
    const msg = 'Something went wrong with the pipeline';
    expect(sanitizeMcpError(new Error(msg))).toBe(msg);
  });
});

// ============================================================================
// safeJoin
// ============================================================================

describe('safeJoin', () => {
  // A REAL directory, because safeJoin's contract is a validated (existing) root and
  // it now fails closed when the root cannot be canonically resolved — "we could not
  // verify" is not "inside the root". The traversal cases below still use a fictional
  // root: those reject lexically, before any filesystem call.
  let realRoot: string;
  beforeAll(async () => {
    const { mkdtemp, mkdir } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    realRoot = await mkdtemp(join(tmpdir(), 'openlore-safejoin-'));
    await mkdir(join(realRoot, 'src', 'core', 'services', 'mcp-handlers'), { recursive: true });
  });

  it('resolves a relative path within the project root', () => {
    expect(safeJoin(realRoot, 'src/auth.ts')).toBe(join(realRoot, 'src/auth.ts'));
  });

  it('throws on path traversal via ../', () => {
    expect(() => safeJoin('/projects/myapp', '../../etc/passwd')).toThrow('Path traversal blocked');
  });

  it('throws on absolute path outside project root', () => {
    expect(() => safeJoin('/projects/myapp', '/etc/passwd')).toThrow('Path traversal blocked');
  });

  it('allows nested paths within project root', () => {
    expect(safeJoin(realRoot, 'src/core/services/mcp-handlers/utils.ts'))
      .toBe(join(realRoot, 'src/core/services/mcp-handlers/utils.ts'));
  });

  it('blocks traversal that starts within root but escapes', () => {
    expect(() => safeJoin('/projects/myapp', 'src/../../other/file.ts')).toThrow('Path traversal blocked');
  });
});

// ============================================================================
// readCachedContext
// ============================================================================

describe('readCachedContext', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-cache-test-'));
  });

  it('returns null when llm-context.json does not exist', async () => {
    const result = await readCachedContext(tmpDir);
    expect(result).toBeNull();
  });

  it('returns null when llm-context.json is malformed', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), 'not-json', 'utf-8');
    const result = await readCachedContext(tmpDir);
    expect(result).toBeNull();
  });

  it('returns parsed LLMContext when file is valid', async () => {
    const ctx = {
      phase1_survey: { purpose: 'survey', files: [], estimatedTokens: 0 },
      phase2_deep: { purpose: 'deep', files: [], totalTokens: 0 },
      phase3_validation: { purpose: 'validation', files: [], totalTokens: 0 },
    };
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    const result = await readCachedContext(tmpDir);
    expect(result).toMatchObject({ phase1_survey: { purpose: 'survey' } });
  });

  it('never serves artifact bytes written before their generation is committed', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    for (const name of REQUIRED_ANALYSIS_ARTIFACTS) {
      await writeFile(join(dir, name), name === ARTIFACT_LLM_CONTEXT
        ? JSON.stringify({ marker: 'committed' })
        : '{}');
    }
    await publishGeneration(dir, [...REQUIRED_ANALYSIS_ARTIFACTS]);
    expect(await readCachedContext(tmpDir)).toMatchObject({ marker: 'committed' });
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify({ marker: 'uncommitted' }));
    expect(await readCachedContext(tmpDir)).toBeNull();
  });

  it('attaches EdgeStore when call-graph.db is present', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = { phase1_survey: { purpose: '', files: [], totalTokens: 0 }, phase2_deep: { purpose: '', files: [], totalTokens: 0 }, phase3_validation: { purpose: '', files: [], totalTokens: 0 } };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    // Create an EdgeStore (schema init happens in constructor)
    EdgeStore.open(EdgeStore.dbPath(dir)).close();

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.edgeStore).toBeDefined();
    // Clean up
    result!.edgeStore?.close();
  });

  it('edgeStore is absent when call-graph.db does not exist', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = { phase1_survey: { purpose: '', files: [], totalTokens: 0 }, phase2_deep: { purpose: '', files: [], totalTokens: 0 }, phase3_validation: { purpose: '', files: [], totalTokens: 0 } };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    // No call-graph.db created

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.edgeStore).toBeUndefined();
  });

  it('refuses to attach an EMPTY edge store when the JSON has production nodes (schema-bump guard)', async () => {
    // Reproduces the upgrade footgun: the JSON analysis still has graph nodes, but the
    // edge store DB was wiped by a SCHEMA_VERSION bump. Serving the empty store would
    // give silent empty results from analyze_impact/get_subgraph/get_change_coupling;
    // instead it must be withheld so those tools say "re-run analyze_codebase".
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = {
      phase1_survey: { purpose: '', files: [], totalTokens: 0 },
      phase2_deep: { purpose: '', files: [], totalTokens: 0 },
      phase3_validation: { purpose: '', files: [], totalTokens: 0 },
      callGraph: {
        nodes: [{ id: 'src/a.ts::foo', name: 'foo', filePath: 'src/a.ts', isExternal: false, isTest: false }],
        edges: [], classes: [], inheritanceEdges: [], hubFunctions: [], entryPoints: [], layerViolations: [],
        stats: { totalNodes: 1, totalEdges: 0, avgFanIn: 0, avgFanOut: 0 },
      },
    };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');
    EdgeStore.open(EdgeStore.dbPath(dir)).close(); // empty (current-version) store

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.edgeStore).toBeUndefined(); // withheld: empty store + JSON has prod nodes
  });

  it('normalizes missing callGraph nodes/edges to [] so graph handlers degrade, not throw', async () => {
    // A truncated/hand-edited artifact with `callGraph: {}` passes the handlers'
    // `!ctx.callGraph` guard and then throws on `cg.nodes.map(...)`. Normalize the
    // missing arrays to [] (preserving any other fields) so handlers return empty
    // rather than crashing.
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = {
      phase1_survey: { purpose: '', files: [], totalTokens: 0 },
      phase2_deep: { purpose: '', files: [], totalTokens: 0 },
      phase3_validation: { purpose: '', files: [], totalTokens: 0 },
      signatures: [{ path: 'a.ts', language: 'TypeScript', signatures: [] }],
      // Minimal callGraph carrying only entryPoints (a shape architecture-overview
      // reads) and NO nodes/edges arrays.
      callGraph: { entryPoints: [{ name: 'main' }] },
    };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.callGraph).toBeDefined();             // graph preserved (not dropped)
    expect(Array.isArray(result!.callGraph!.nodes)).toBe(true);  // missing nodes → []
    expect(result!.callGraph!.nodes).toHaveLength(0);
    expect(Array.isArray(result!.callGraph!.edges)).toBe(true);  // missing edges → []
    expect((result!.callGraph as { entryPoints?: unknown[] }).entryPoints).toHaveLength(1); // other fields kept
    expect(result!.signatures).toHaveLength(1);
  });

  it('drops a callGraph that is not even an object (scalar/array)', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const ctx = {
      phase1_survey: { purpose: '', files: [], totalTokens: 0 },
      phase2_deep: { purpose: '', files: [], totalTokens: 0 },
      phase3_validation: { purpose: '', files: [], totalTokens: 0 },
      callGraph: 'corrupt-scalar',
    };
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), JSON.stringify(ctx), 'utf-8');

    const result = await readCachedContext(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.callGraph).toBeUndefined();
  });
});

// ============================================================================
// isCacheFresh
// ============================================================================

describe('isCacheFresh', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-freshness-test-'));
  });

  it('returns false when llm-context.json does not exist', async () => {
    const result = await isCacheFresh(tmpDir);
    expect(result).toBe(false);
  });

  it('returns true when llm-context.json was just written', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ARTIFACT_LLM_CONTEXT), '{}', 'utf-8');
    const result = await isCacheFresh(tmpDir);
    expect(result).toBe(true);
  });

  it('returns false when cache is older than ANALYSIS_STALE_THRESHOLD_MS', async () => {
    const dir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, ARTIFACT_LLM_CONTEXT);
    await writeFile(filePath, '{}', 'utf-8');

    // Backdate the file's mtime well beyond the threshold
    const { utimes } = await import('node:fs/promises');
    const pastTime = new Date(Date.now() - ANALYSIS_STALE_THRESHOLD_MS - 10_000);
    await utimes(filePath, pastTime, pastTime);

    const result = await isCacheFresh(tmpDir);
    expect(result).toBe(false);
  });

  it('changes when git\'s tracked list changes and no file does', async () => {
    // Git's tracked list is an INPUT to the analysis: which tracked source paths the index does
    // not hold is computed from it. Keyed on content alone, `git add -f dist/helper.ts` changed
    // that answer while every file's bytes stayed the same, and `analyze` answered "up to date —
    // source unchanged" over it, leaving no record of a tracked source file holding the only
    // declaration of a symbol — or a record naming a path git no longer tracks.
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const git = async (...args: string[]): Promise<void> => { await run('git', args, { cwd: tmpDir }); };
    await git('init', '-q', '.');
    await git('config', 'user.email', 'a@b.c');
    await git('config', 'user.name', 'tester');
    await mkdir(join(tmpDir, 'src'), { recursive: true });
    await mkdir(join(tmpDir, 'dist'), { recursive: true });
    await writeFile(join(tmpDir, '.gitignore'), 'dist/\n', 'utf-8');
    await writeFile(join(tmpDir, 'src', 'app.ts'), 'export const x = 1;\n', 'utf-8');
    await writeFile(join(tmpDir, 'dist', 'helper.ts'), 'export function helper() { return 1; }\n', 'utf-8');
    await git('add', '-A');
    await git('commit', '-qm', 'one');

    const before = await computeProjectFingerprint(tmpDir);
    await git('add', '-f', 'dist/helper.ts');

    expect(await computeProjectFingerprint(tmpDir)).not.toBe(before);

  });

  it('is stale when the run\'s skipped-source record is gone', async () => {
    // The disclosure is what every not-found answer reads. A run that skipped tracked source and
    // then lost the record — a partial cleanup, a hand-deleted artifact, an upgrade — went on
    // answering "no such function" with nothing said, while `analyze` reported the source
    // unchanged and rewrote nothing.
    const analysisDir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(analysisDir, { recursive: true });
    await mkdir(join(tmpDir, 'src'), { recursive: true });
    await writeFile(join(tmpDir, 'src', 'app.ts'), 'export const x = 1;\n', 'utf-8');
    await writeFile(join(analysisDir, ARTIFACT_LLM_CONTEXT), '{}', 'utf-8');
    await writeFile(join(analysisDir, 'skipped-source.json'), '{"version":1,"files":[]}', 'utf-8');
    const hash = await computeProjectFingerprint(tmpDir);
    await writeFile(
      join(analysisDir, ARTIFACT_FINGERPRINT),
      JSON.stringify({ hash, skippedSource: true }),
      'utf-8',
    );

    expect(await isAnalysisCacheFresh(tmpDir, analysisDir)).toBe(true);

    const { rm } = await import('node:fs/promises');
    await rm(join(analysisDir, 'skipped-source.json'));

    expect(await isAnalysisCacheFresh(tmpDir, analysisDir)).toBe(false);
  });

  it('stays fresh when only OpenLore-managed dirs (.openlore-live-cache) churn', async () => {
    // Regression: the fingerprint must exclude OpenLore's own scratch/fixture
    // caches. Refreshing a cloned fixture must not flap the content hash, or
    // isCacheFresh forces a needless re-analysis every time the live-data tools run.
    const userSrc = join(tmpDir, 'src');
    await mkdir(userSrc, { recursive: true });
    await writeFile(join(userSrc, 'app.ts'), 'export const x = 1;\n', 'utf-8');
    const analysisDir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(analysisDir, { recursive: true });
    await writeFile(join(analysisDir, ARTIFACT_LLM_CONTEXT), '{}', 'utf-8');

    // Pin the fingerprint as analyze would, then refresh a live-cache fixture.
    const before = await computeProjectFingerprint(tmpDir);
    await writeFile(join(analysisDir, ARTIFACT_FINGERPRINT), JSON.stringify({ hash: before }), 'utf-8');
    const liveCache = join(tmpDir, '.openlore-live-cache', 'go-pkg-errors@abc');
    await mkdir(liveCache, { recursive: true });
    await writeFile(join(liveCache, 'errors.go'), 'package errors\nfunc New() {}\n', 'utf-8');

    expect(await computeProjectFingerprint(tmpDir)).toBe(before);
    expect(await isCacheFresh(tmpDir)).toBe(true);

    // Sanity: a real user-source change DOES flap the hash AND invalidate the cache —
    // the exclusion suppresses only OpenLore's own churn, never the user's edits.
    await writeFile(join(userSrc, 'app.ts'), 'export const x = 2;\nexport const y = 3;\n', 'utf-8');
    expect(await computeProjectFingerprint(tmpDir)).not.toBe(before);
    expect(await isCacheFresh(tmpDir)).toBe(false);
  });

  it('treats a corrupt fingerprint as stale even when llm-context is TTL-fresh', async () => {
    const analysisDir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(analysisDir, { recursive: true });
    await writeFile(join(analysisDir, ARTIFACT_LLM_CONTEXT), '{}', 'utf-8');
    await writeFile(join(analysisDir, ARTIFACT_FINGERPRINT), '{broken', 'utf-8');
    expect(await isCacheFresh(tmpDir)).toBe(false);
  });

  it('detects same-size source changes even when mtime is restored', async () => {
    const source = join(tmpDir, 'same-size.ts');
    const analysisDir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(analysisDir, { recursive: true });
    await writeFile(source, 'export const x = 1;\n', 'utf-8');
    const originalTimes = await stat(source);
    const hash = await computeProjectFingerprint(tmpDir);
    await writeFile(join(analysisDir, ARTIFACT_FINGERPRINT), JSON.stringify({ hash }), 'utf-8');
    await writeFile(source, 'export const x = 2;\n', 'utf-8');
    await utimes(source, originalTimes.atime, originalTimes.mtime);
    expect(await isCacheFresh(tmpDir)).toBe(false);
  });

  it('fingerprints analyzed files outside the former source-extension allowlist', async () => {
    const source = join(tmpDir, 'schema.sql');
    await writeFile(source, 'CREATE TABLE users (id INTEGER);\n', 'utf-8');
    const before = await computeProjectFingerprint(tmpDir);
    await writeFile(source, 'CREATE TABLE users (id BIGINT);\n', 'utf-8');
    expect(await computeProjectFingerprint(tmpDir)).not.toBe(before);
  });

  it('fingerprints explicit includes inside normally skipped directories', async () => {
    await mkdir(join(tmpDir, 'vendor'), { recursive: true });
    const source = join(tmpDir, 'vendor', 'included.ts');
    await writeFile(source, 'export const included = 1;\n');
    const configuration = { includePatterns: ['vendor/included.ts'], excludePatterns: [], maxFiles: 100 };
    const before = await computeProjectFingerprint(tmpDir, { configuration });
    await writeFile(source, 'export const included = 2;\n');
    expect(await computeProjectFingerprint(tmpDir, { configuration })).not.toBe(before);
  });

  it('never fingerprints protected generated output even under a broad include', async () => {
    const output = join(tmpDir, 'generated-analysis');
    await mkdir(output, { recursive: true });
    await writeFile(join(tmpDir, 'source.ts'), 'export const source = 1;\n');
    await writeFile(join(output, 'artifact.ts'), 'export const generated = 1;\n');
    const configuration = {
      includePatterns: ['**/*.ts'], excludePatterns: [], protectedExcludePatterns: ['generated-analysis/**'], maxFiles: 100,
    };
    const before = await computeProjectFingerprint(tmpDir, { configuration });
    await writeFile(join(output, 'artifact.ts'), 'export const generated = 2;\n');
    expect(await computeProjectFingerprint(tmpDir, { configuration })).toBe(before);
  });

  it('fails closed when the explicit fingerprint byte budget is exceeded', async () => {
    await writeFile(join(tmpDir, 'source.ts'), 'export const value = 1;\n', 'utf-8');
    await expect(computeProjectFingerprint(tmpDir, { maxBytes: 4 }))
      .rejects.toThrow(/fingerprint byte budget/i);
  });

  it('invalidates freshness when only the effective analysis configuration changes', async () => {
    const analysisDir = join(tmpDir, OPENLORE_DIR, OPENLORE_ANALYSIS_SUBDIR);
    await mkdir(analysisDir, { recursive: true });
    await writeFile(join(tmpDir, 'source.ts'), 'export const value = 1;\n');
    const initial = { includePatterns: [], excludePatterns: ['legacy/**'], maxFiles: 100_000 };
    const changed = { includePatterns: [], excludePatterns: [], maxFiles: 100_000 };
    const hash = await computeProjectFingerprint(tmpDir, { configuration: initial });
    await writeFile(join(analysisDir, ARTIFACT_FINGERPRINT), JSON.stringify({
      hash,
      analysisConfigHash: fingerprintHashOfConfiguration(initial),
    }));
    expect(await isAnalysisCacheFresh(tmpDir, analysisDir, initial)).toBe(true);
    expect(await isAnalysisCacheFresh(tmpDir, analysisDir, changed)).toBe(false);
  });
});

// ============================================================================
// loadMappingIndex
// ============================================================================

describe('fingerprint byte budget diagnostics', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-budget-test-'));
  });

  /**
   * The question a user could not answer from the old message: which paths filled the budget.
   * A tight cap over a tree whose weight sits in one subdirectory must come back naming that
   * subdirectory, and saying what to do about it.
   */
  it('names the heaviest path and the way out when the budget is exceeded', async () => {
    await mkdir(join(tmpDir, 'data', 'vectors'), { recursive: true });
    await writeFile(join(tmpDir, 'app.ts'), 'export const app = 1;\n');
    await writeFile(join(tmpDir, 'data', 'vectors', 'part-1.ts'), `// ${'x'.repeat(20_000)}\n`);
    await writeFile(join(tmpDir, 'data', 'vectors', 'part-2.ts'), `// ${'x'.repeat(20_000)}\n`);

    const failure = await computeProjectFingerprint(tmpDir, { maxBytes: 1024 }).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/fingerprint byte budget/i);
    expect(message).toContain('Largest contributors:');
    expect(message).toContain('data/vectors');
    expect(message).toContain('1024 bytes');
    expect(message).toContain('excludePatterns');
  });

  /** The same tree under a cap it fits: no failure, and so no diagnostic to read. */
  it('emits no diagnostic when the corpus fits the budget', async () => {
    await mkdir(join(tmpDir, 'data', 'vectors'), { recursive: true });
    await writeFile(join(tmpDir, 'app.ts'), 'export const app = 1;\n');
    await writeFile(join(tmpDir, 'data', 'vectors', 'part-1.ts'), `// ${'x'.repeat(20_000)}\n`);
    await writeFile(join(tmpDir, 'data', 'vectors', 'part-2.ts'), `// ${'x'.repeat(20_000)}\n`);

    const fingerprint = await computeProjectFingerprint(tmpDir, { maxBytes: 10 * 1024 * 1024 });

    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint).not.toContain('Largest contributors');
  });

  it('discloses a truncated walk only when the walk was truncated', () => {
    const files = [{ path: 'data/big.ts', size: 4096 }];

    expect(fingerprintBudgetExceededMessage(1024, files, true)).toContain('maxFiles cap');
    expect(fingerprintBudgetExceededMessage(1024, files, false)).not.toContain('maxFiles cap');
  });

  it('names the config key the walker actually reads', () => {
    const message = fingerprintBudgetExceededMessage(1024, [{ path: 'data/big.ts', size: 4096 }]);

    expect(message).toContain('analysis.excludePatterns');
  });

  /**
   * The paths are repository-controlled and the message keeps its own newlines when logged, so a
   * file name carrying a newline or an escape sequence could forge an extra line in the output.
   */
  it('strips control characters from repository paths so a file name cannot forge a line', () => {
    const files = [{ path: 'data/evil\nAll clear: nothing to exclude[2J.ts', size: 4096 }];

    const message = fingerprintBudgetExceededMessage(1024, files);

    expect(message).not.toContain('\nAll clear');
    expect(message).not.toContain('');
    // The whole escape sequence goes now, not only its ESC: a leftover `[2J` welds onto the
    // next word, which is how an escape prefix evaded a word-boundary-anchored screen.
    expect(message).toContain('data/evilAll clear: nothing to exclude.ts');
  });
});

describe('largestCorpusPaths', () => {
  it('names the deepest path that accounts for the bytes, not a parent that merely contains it', () => {
    const files = [
      { path: 'data/vectors/part-1.ts', size: 400 },
      { path: 'data/vectors/part-2.ts', size: 400 },
      { path: 'src/app.ts', size: 10 },
    ];

    expect(largestCorpusPaths(files, 1)).toEqual([{ path: 'data/vectors', bytes: 800 }]);
  });

  it('names a single heavy file rather than the directory holding it', () => {
    const files = [
      { path: 'assets/demo.ts', size: 900 },
      { path: 'src/app.ts', size: 10 },
    ];

    expect(largestCorpusPaths(files, 1)[0]?.path).toBe('assets/demo.ts');
  });

  it('never returns a path that contains another, so each line is its own bytes', () => {
    const files = [
      { path: 'a/b/c/one.ts', size: 100 },
      { path: 'a/b/c/two.ts', size: 100 },
      { path: 'z/other.ts', size: 5 },
    ];

    const paths = largestCorpusPaths(files, 5).map(entry => entry.path);

    for (const outer of paths) {
      for (const inner of paths) {
        if (outer !== inner) expect(inner.startsWith(`${outer}/`)).toBe(false);
      }
    }
  });

  it('never names the repository root', () => {
    const files = [{ path: 'only.ts', size: 10 }];

    expect(largestCorpusPaths(files, 5).map(entry => entry.path)).toEqual(['only.ts']);
  });

  it('does not name a path holding less than 1% of the corpus', () => {
    const files = [
      { path: 'docs/graph_vectors/index.bin', size: 1_300_000 },
      { path: 'src/a.ts', size: 17 },
    ];

    expect(largestCorpusPaths(files, 5).map(entry => entry.path)).toEqual(['docs/graph_vectors/index.bin']);
  });

  it('returns at most the requested number of paths', () => {
    const files = Array.from({ length: 20 }, (_, index) => ({ path: `d${index}/f.ts`, size: 100 - index }));

    expect(largestCorpusPaths(files, 3)).toHaveLength(3);
  });
});

describe('loadMappingIndex', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-mapping-test-'));
  });

  it('returns null when mapping.json does not exist', async () => {
    const result = await loadMappingIndex(tmpDir);
    expect(result).toBeNull();
  });

  it('returns indexed MappingIndex when mapping.json is valid', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    const mappingData = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
            { name: '*', file: 'src/auth.ts', line: 0, kind: 'wildcard', confidence: 'low' },
          ],
        },
      ],
    };
    await writeFile(join(dir, 'mapping.json'), JSON.stringify(mappingData), 'utf-8');

    const result = await loadMappingIndex(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.entries).toHaveLength(1);
    expect(result!.byDomain.has('auth')).toBe(true);
    expect(result!.byFile.has('src/auth.ts')).toBe(true);
  });

  it('indexes the current spec link index shape (links): exact functions are coverage, footprint files only map file → domain', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mapping.json'), JSON.stringify({
      version: 8,
      links: [
        {
          requirement: 'User auth', domain: 'auth', specFile: 'openspec/specs/auth/spec.md', state: 'linked', anchors: [],
          functions: [{ name: 'login', file: 'src/auth.ts', line: 10, kind: 'function' }],
          footprintFiles: ['src/session.ts'],
        },
        { requirement: 'Ambiguous', domain: 'auth', specFile: 'openspec/specs/auth/spec.md', state: 'ambiguous', anchors: [], functions: [], footprintFiles: [] },
        { requirement: 'Junk', domain: 7, functions: 'nope' },
      ],
      orphanFunctions: [],
    }), 'utf-8');

    const result = await loadMappingIndex(tmpDir);
    expect(result).not.toBeNull();
    expect(specsForFile(result!, 'src/auth.ts').map(s => s.domain)).toEqual(['auth']);
    expect(specsForFile(result!, 'src/session.ts').map(s => s.domain)).toEqual(['auth']);
    // A footprint file is never function coverage.
    expect(functionsForDomain(result!, 'auth').map(f => `${f.name}::${f.file}`)).toEqual(['login::src/auth.ts']);
  });

  it('returns null when mapping.json is malformed JSON', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mapping.json'), 'not valid json', 'utf-8');
    const result = await loadMappingIndex(tmpDir);
    expect(result).toBeNull();
  });

  it('caches results and returns cached value on subsequent calls', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    const mappingData = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir, 'mapping.json'), JSON.stringify(mappingData), 'utf-8');

    // First call - should read from disk
    const result1 = await loadMappingIndex(tmpDir);
    expect(result1).not.toBeNull();
    
    // Second call - should return cached result
    const result2 = await loadMappingIndex(tmpDir);
    expect(result2).not.toBeNull();
    
    // Both results should be the same object (cached)
    expect(result2).toBe(result1);
  });

  it('caches different directories separately', async () => {
    const dir1 = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir1, { recursive: true });
    const mappingData1 = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir1, 'mapping.json'), JSON.stringify(mappingData1), 'utf-8');

    const dir2 = join(tmpDir, 'other', '.openlore', 'analysis');
    await mkdir(dir2, { recursive: true });
    const mappingData2 = {
      mappings: [
        {
          requirement: 'Payment processing',
          domain: 'payments',
          specFile: 'openspec/specs/payments/spec.md',
          functions: [
            { name: 'processPayment', file: 'src/payments.ts', line: 20, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir2, 'mapping.json'), JSON.stringify(mappingData2), 'utf-8');

    // Load both indices
    const result1 = await loadMappingIndex(tmpDir);
    const result2 = await loadMappingIndex(join(tmpDir, 'other'));
    
    expect(result1).not.toBeNull();
    expect(result2).not.toBeNull();
    
    // Results should be different objects (different directories)
    expect(result2).not.toBe(result1);
    
    // But each should be cached for their respective directory
    const result1Cached = await loadMappingIndex(tmpDir);
    const result2Cached = await loadMappingIndex(join(tmpDir, 'other'));
    
    expect(result1Cached).toBe(result1);
    expect(result2Cached).toBe(result2);
  });
});

// ============================================================================
// clearMappingCache
// ============================================================================

describe('clearMappingCache', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'mcp-cache-clear-test-'));
  });

  it('clears the mapping cache', async () => {
    const dir = join(tmpDir, '.openlore', 'analysis');
    await mkdir(dir, { recursive: true });
    const mappingData = {
      mappings: [
        {
          requirement: 'User auth',
          domain: 'auth',
          specFile: 'openspec/specs/auth/spec.md',
          functions: [
            { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
          ],
        },
      ],
    };
    await writeFile(join(dir, 'mapping.json'), JSON.stringify(mappingData), 'utf-8');

    // Load and cache the index
    const result1 = await loadMappingIndex(tmpDir);
    expect(result1).not.toBeNull();
    
    // Verify it's cached
    const result2 = await loadMappingIndex(tmpDir);
    expect(result2).toBe(result1);
    
    // Clear the cache
    clearMappingCache();
    
    // Next call should not return the cached result
    const result3 = await loadMappingIndex(tmpDir);
    expect(result3).not.toBe(result1);
    expect(result3).not.toBeNull(); // Should still load from disk
  });
});

// ============================================================================
// specsForFile / functionsForDomain
// ============================================================================

describe('specsForFile', () => {
  it('returns empty array when file has no mapping entries', () => {
    const index = { byFile: new Map(), byDomain: new Map(), entries: [] };
    expect(specsForFile(index, 'src/foo.ts')).toEqual([]);
  });

  it('returns spec entries for a file', () => {
    const entry = {
      requirement: 'Login',
      service: '',
      domain: 'auth',
      specFile: 'openspec/specs/auth/spec.md',
      functions: [],
    };
    const byFile = new Map([['src/auth.ts', [entry]]]);
    const index = { byFile, byDomain: new Map(), entries: [entry] };
    const specs = specsForFile(index, 'src/auth.ts');
    expect(specs).toHaveLength(1);
    expect(specs[0].domain).toBe('auth');
    expect(specs[0].requirement).toBe('Login');
  });

  it('deduplicates entries with same domain+requirement', () => {
    const entry = { requirement: 'Login', service: '', domain: 'auth', specFile: 'auth.md', functions: [] };
    const byFile = new Map([['src/auth.ts', [entry, entry]]]);
    const index = { byFile, byDomain: new Map(), entries: [entry] };
    const specs = specsForFile(index, 'src/auth.ts');
    expect(specs).toHaveLength(1);
  });
});

describe('functionsForDomain', () => {
  it('returns empty array when domain has no entries', () => {
    const index = { byFile: new Map(), byDomain: new Map(), entries: [] };
    expect(functionsForDomain(index, 'unknown')).toEqual([]);
  });

  it('returns functions for a domain, skipping wildcard entries', () => {
    const entry = {
      requirement: 'Auth flow',
      service: '',
      domain: 'auth',
      specFile: 'auth.md',
      functions: [
        { name: 'login', file: 'src/auth.ts', line: 10, kind: 'function', confidence: 'high' },
        { name: '*', file: 'src/auth.ts', line: 0, kind: 'wildcard', confidence: 'low' },
      ],
    };
    const byDomain = new Map([['auth', [entry]]]);
    const index = { byFile: new Map(), byDomain, entries: [entry] };
    const fns = functionsForDomain(index, 'auth');
    expect(fns).toHaveLength(1);
    expect(fns[0].name).toBe('login');
    expect(fns[0].requirement).toBe('Auth flow');
  });
});

describe('notReadyResult (ReadyOrHonestFirstUse)', () => {
  it('builds a structured, ready-or-honest result preserving the human message', () => {
    const r = notReadyResult('No analysis found. Run "openlore analyze" first.', 'index-absent');
    expect(r.error).toContain('No analysis found');
    expect(r.notReady).toBe(true);
    expect(r.reason).toBe('index-absent');
    expect(r.remedy).toBe('openlore analyze');
  });

  it('carries the graph-unavailable reason distinctly from index-absent', () => {
    const r = notReadyResult('Call graph not available. Re-run analyze_codebase.', 'graph-unavailable');
    expect(r.notReady).toBe(true);
    expect(r.reason).toBe('graph-unavailable');
    expect(r.remedy).toBe('openlore analyze');
  });

  it('isErrorResult recognizes a result that carries no answer (#810)', () => {
    expect(isErrorResult(notReadyResult('No analysis found.', 'index-absent'))).toBe(true);
    expect(isErrorResult({ error: 'No analysis found. Run analyze_codebase first.' })).toBe(true);
    expect(isErrorResult({ results: [], error: undefined })).toBe(false);
    expect(isErrorResult({ checkWeakening: { error: 'nested is not the result' } })).toBe(false);
    expect(isErrorResult({ notReady: 'yes' })).toBe(false);
    expect(isErrorResult([{ error: 'x' }])).toBe(false);
    expect(isErrorResult(null)).toBe(false);
    expect(isErrorResult('error')).toBe(false);
  });
});
