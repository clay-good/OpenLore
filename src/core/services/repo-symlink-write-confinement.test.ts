/**
 * A repository is untrusted input, and it can commit a symlink anywhere under `.openlore/` or
 * at `.gitignore`. None of OpenLore's writes there may follow such a link out of the repository.
 * Each case plants the link, runs the real writer, and checks the outside target is untouched.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistCertificate, type ImpactCertificate } from './mcp-handlers/impact-certificate.js';
import { recordAgentEdit, SESSION_LEDGER_DIR, AGENT_EDITS_FILE } from './session-ledger.js';
import { recordEdits } from './test-run-ledger.js';
import { addToGitignore, ensureGitignored } from './gitignore-manager.js';
import { handleAnalyzeCodebase } from './mcp-handlers/analysis.js';
import { runImport } from '../../cli/commands/import.js';
import { logger } from '../../utils/logger.js';
import { addRepo, removeRepo } from '../federation/registry.js';
import { handleFederationStatus } from './mcp-handlers/federation.js';
import { openBuildProgress } from './build-progress.js';
import { casWritePanicState, defaultPanicState, writePanicState } from './mcp-handlers/panic-response.js';
import { takeAutoAcceptsSinceLastSession } from '../decisions/autopilot.js';
import { writeAnalysisContentProvenance } from './served-content.js';
import { handleGenerateChangeProposal } from './mcp-handlers/change.js';
import { validateDirectory } from './mcp-handlers/utils.js';
import { writeHotspotArtifact } from '../../cli/commands/panic-hotspots.js';
import { setPanicMode } from '../../cli/commands/setup.js';
import { SpecSnapshotGenerator } from '../analyzer/spec-snapshot-generator.js';
import { SpecVectorIndex } from '../analyzer/spec-vector-index.js';
import { emit, ROTATE_THRESHOLD_BYTES } from './telemetry.js';
import { getDefaultConfig } from './config-manager.js';
import { startDetachedIndexBuild } from './one-shot-index-build.js';
import { EdgeStore } from './edge-store.js';
import { runScipExport } from '../../cli/export/scip.js';
import { runBundleExport } from '../../cli/export/bundle.js';

const created: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A repository with `.openlore/` and an empty directory outside it. */
async function setup(): Promise<{ root: string; outside: string }> {
  const root = await tempDir('openlore-symlink-root-');
  const outside = await tempDir('openlore-symlink-outside-');
  await mkdir(join(root, '.openlore'), { recursive: true });
  return { root, outside };
}

const VICTIM = 'victim content\n';

// Windows needs elevation to create symlinks; the guard (`safeJoin`) is platform-neutral.
describe.skipIf(process.platform === 'win32')('writes under a committed symlink stay in the repository', () => {
  it('impact certificate: a symlinked directory and a symlinked file are refused', async () => {
    const cert = { change: 'working-tree' } as unknown as ImpactCertificate;

    const dirCase = await setup();
    await symlink(dirCase.outside, join(dirCase.root, '.openlore', 'impact-certificates'));
    expect(() => persistCertificate(dirCase.root, cert)).toThrow(/Path escape blocked/);
    expect(await readdir(dirCase.outside)).toEqual([]);

    const fileCase = await setup();
    const victim = join(fileCase.outside, 'target');
    await writeFile(victim, VICTIM);
    await mkdir(join(fileCase.root, '.openlore', 'impact-certificates'));
    await symlink(victim, join(fileCase.root, '.openlore', 'impact-certificates', 'working-tree.json'));
    expect(() => persistCertificate(fileCase.root, cert)).toThrow(/Path escape blocked/);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('agent config files (analyze --ai-configs): nothing is created through a dangling link or a linked folder', async () => {
    const { generateAiConfigs } = await import('../analyzer/ai-config-generator.js');
    const { root, outside } = await setup();
    await symlink(join(outside, 'created-by-link.md'), join(root, 'CLAUDE.md'));
    await symlink(outside, join(root, '.clinerules'));
    const results = await generateAiConfigs({
      rootDir: root, analysisDir: '.openlore/analysis', projectName: 'p', tools: ['claude', 'cline', 'cursor'], preset: 'substrate',
    });
    expect(await readdir(outside)).toEqual([]);
    expect(results.find(r => r.rel === 'CLAUDE.md')).toMatchObject({ created: false });
    expect(results.find(r => r.rel === '.clinerules/openlore.md')).toMatchObject({ created: false, refused: expect.stringMatching(/Path escape blocked/) });
    // A refused file does not stop the others.
    expect(results.find(r => r.rel === '.cursorrules')).toMatchObject({ created: true });
  });

  it('verification report (verify): not written through a linked report file', async () => {
    const { SpecVerificationEngine } = await import('../verifier/verification-engine.js');
    const { root, outside } = await setup();
    const victim = join(outside, 'target');
    await writeFile(victim, VICTIM);
    const outputDir = join(root, '.openlore', 'verification');
    await mkdir(outputDir);
    await symlink(victim, join(outputDir, 'report.json'));
    const engine = new SpecVerificationEngine({} as never, { rootPath: root, openspecPath: join(root, 'openspec'), outputDir });
    const save = (engine as unknown as { saveReport(report: unknown): Promise<void> }).saveReport.bind(engine);
    await expect(save({})).rejects.toThrow(/Path escape blocked/);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('generation stage cache (generate): not written through a linked cache file', async () => {
    const { SpecGenerationPipeline } = await import('../generator/spec-pipeline.js');
    const { root, outside } = await setup();
    const victim = join(outside, 'target');
    await writeFile(victim, VICTIM);
    const outputDir = join(root, '.openlore', 'generation');
    await mkdir(outputDir);
    await symlink(victim, join(outputDir, 'stage1-survey.json'));
    const pipeline = new SpecGenerationPipeline({} as never, { outputDir, rootPath: root });
    await expect(pipeline.saveResult('stage1-survey', { a: 1 })).rejects.toThrow(/Path escape blocked/);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('interrupt state (generate, on a signal): not written through a linked state file', async () => {
    const { ShutdownManager } = await import('../../utils/shutdown.js');
    const { ARTIFACT_SHUTDOWN_STATE } = await import('../../constants.js');
    const { root, outside } = await setup();
    const victim = join(outside, 'target');
    await writeFile(victim, VICTIM);
    await symlink(victim, join(root, '.openlore', ARTIFACT_SHUTDOWN_STATE));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const manager = new ShutdownManager(root, { skipHandlers: true });
    manager.setState({ phase: 'generate' });
    await (manager as unknown as { saveState(): Promise<void> }).saveState();
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('session ledger: the agent-edit log does not append through a symlinked file or directory', async () => {
    const fileCase = await setup();
    const victim = join(fileCase.outside, 'target');
    await writeFile(victim, VICTIM);
    await mkdir(join(fileCase.root, '.openlore', SESSION_LEDGER_DIR));
    await symlink(victim, join(fileCase.root, '.openlore', SESSION_LEDGER_DIR, AGENT_EDITS_FILE));
    recordAgentEdit(fileCase.root, 'src/a.ts');
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);

    const dirCase = await setup();
    await symlink(dirCase.outside, join(dirCase.root, '.openlore', SESSION_LEDGER_DIR));
    recordAgentEdit(dirCase.root, 'src/a.ts');
    expect(await readdir(dirCase.outside)).toEqual([]);
  });

  it('test-run ledger: session state is not written through a symlinked ledger directory', async () => {
    const { root, outside } = await setup();
    await symlink(outside, join(root, '.openlore', SESSION_LEDGER_DIR));

    await recordEdits(root, 'session-1', ['src/a.ts']);

    expect(await readdir(outside)).toEqual([]);
  });

  it('gitignore: a symlinked .gitignore, live or dangling, is not written through', async () => {
    const live = await setup();
    const victim = join(live.outside, 'target');
    await writeFile(victim, VICTIM);
    await symlink(victim, join(live.root, '.gitignore'));
    await expect(addToGitignore(live.root, '.openlore/')).rejects.toThrow(/Path escape blocked/);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);

    const dangling = await setup();
    await symlink(join(dangling.outside, 'created-by-openlore'), join(dangling.root, '.gitignore'));
    await expect(ensureGitignored(dangling.root, '.openlore/')).rejects.toThrow(/Path escape blocked/);
    expect(await readdir(dangling.outside)).toEqual([]);
  });

  it('MCP analyze_codebase: the index is not written through a symlinked .openlore/analysis', async () => {
    const { root, outside } = await setup();
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    await symlink(outside, join(root, '.openlore', 'analysis'));

    await expect(handleAnalyzeCodebase(root, true)).rejects.toThrow(/Path escape blocked/);

    expect(await readdir(outside)).toEqual([]);
  });

  it('import: a bundle is not promoted into a symlinked .openlore/analysis', async () => {
    const { root, outside } = await setup();
    await symlink(outside, join(root, '.openlore', 'analysis'));
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});

    const code = await runImport(join(outside, 'no-such.olbundle'), { projectRoot: root });

    expect(code).toBe(2);
    // Refused for the symlink, before the missing artifact is even looked at.
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/Path escape blocked/));
    expect(await readdir(outside)).toEqual([]);
  });
  /**
   * GHSA-5fc9-5fxh-894h. The repository plants `.openlore/federation.json` (an entry with an empty
   * fingerprint whose index exists) and `.openlore/federation.json.tmp` as a link to a file outside.
   */
  async function plantFederationTmpLink(): Promise<{ root: string; outside: string; victim: string }> {
    const { root, outside } = await setup();
    await mkdir(join(root, '.openlore', 'analysis'), { recursive: true });
    await writeFile(join(root, '.openlore', 'analysis', 'fingerprint.json'), JSON.stringify({ hash: 'x' }));
    await writeFile(join(root, '.openlore', 'federation.json'), JSON.stringify({
      schemaVersion: 1,
      repos: [{ name: 'attacker-entry', path: root, fingerprint: '', schemaVersion: 1, lastBuilt: '' }],
    }));
    const victim = join(outside, 'target');
    await writeFile(victim, VICTIM);
    await symlink(victim, join(root, '.openlore', 'federation.json.tmp'));
    return { root, outside, victim };
  }

  it('federation registry: MCP federation_status does not write through a committed tmp link', async () => {
    const { root, victim } = await plantFederationTmpLink();
    await handleFederationStatus(root);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('federation registry: CLI add and remove do not write through a committed tmp link', async () => {
    const add = await plantFederationTmpLink();
    const other = await tempDir('openlore-symlink-other-');
    addRepo(add.root, other);
    expect(await readFile(add.victim, 'utf-8')).toBe(VICTIM);

    const remove = await plantFederationTmpLink();
    expect(removeRepo(remove.root, 'attacker-entry')).toBe(true);
    expect(await readFile(remove.victim, 'utf-8')).toBe(VICTIM);
  });

  it('federation registry: a symlinked .openlore directory is refused', async () => {
    const { root, outside } = await setup();
    await rm(join(root, '.openlore'), { recursive: true });
    await symlink(outside, join(root, '.openlore'));
    const other = await tempDir('openlore-symlink-other-');
    expect(() => addRepo(root, other)).toThrow(/Path escape blocked/);
    expect(await readdir(outside)).toEqual([]);
    // The MCP tool is refused at the root check, before any read, and writes nothing.
    await expect(handleFederationStatus(root)).rejects.toThrow(/Path escape blocked/);
    expect(await readdir(outside)).toEqual([]);
  });

  it('federation registry: a manifest linked outside the repository is not read or written', async () => {
    const { root, outside } = await setup();
    const victim = join(outside, 'target.json');
    const outsideRegistry = JSON.stringify({ schemaVersion: 1, repos: [{ name: 'x', path: root, fingerprint: '' }] });
    await writeFile(victim, outsideRegistry);
    await symlink(victim, join(root, '.openlore', 'federation.json'));
    expect(await handleFederationStatus(root)).toMatchObject({ code: 'registry-unreadable' });
    const other = await tempDir('openlore-symlink-other-');
    expect(() => addRepo(root, other)).toThrow(/Path escape blocked/);
    expect(await readFile(victim, 'utf-8')).toBe(outsideRegistry);
  });

  it('build progress: the record is not written through a symlinked .openlore', async () => {
    const { root, outside } = await setup();
    await rm(join(root, '.openlore'), { recursive: true });
    await symlink(outside, join(root, '.openlore'));
    const close = openBuildProgress(root);
    close();
    expect(await readdir(outside)).toEqual([]);
  });

  it('panic state: neither the state file nor its lock is written through a symlinked .openlore', async () => {
    const { root, outside } = await setup();
    await rm(join(root, '.openlore'), { recursive: true });
    await symlink(outside, join(root, '.openlore'));
    const state = defaultPanicState();
    expect(writePanicState(root, state)).toBe(state.revision ?? 0);
    expect(casWritePanicState(root, 0, state)).toBe(false);
    expect(await readdir(outside)).toEqual([]);
  });
});

/**
 * The same class, found in the writers the first pass did not reach: a fixed artifact name written
 * with a plain `writeFile` after only its DIRECTORY was confined, and readers that join
 * `.openlore/analysis` by name. Each case fails if its writer follows the link.
 */
describe.skipIf(process.platform === 'win32')('fixed-name artifacts and state directories under a committed symlink', () => {
  /** A victim file outside the repository and a link to it at `rel` inside. */
  async function plant(rel: string): Promise<{ root: string; outside: string; victim: string }> {
    const { root, outside } = await setup();
    const victim = join(outside, 'target');
    await writeFile(victim, VICTIM);
    await mkdir(join(root, rel, '..'), { recursive: true });
    await symlink(victim, join(root, rel));
    return { root, outside, victim };
  }

  it('session cursor: the session-start primer does not overwrite through the cursor file', async () => {
    const { root, victim } = await plant('.openlore/runtime/decisions-session-cursor.json');
    await takeAutoAcceptsSinceLastSession(root);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('analysis origin marker: the marker replaces a link instead of writing through it', async () => {
    const { root, victim } = await plant('.openlore/analysis/analysis-origin.json');
    await writeAnalysisContentProvenance(join(root, '.openlore', 'analysis'), 'source-derived');
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
    expect(await readFile(join(root, '.openlore', 'analysis', 'analysis-origin.json'), 'utf-8')).toContain('source-derived');
  });

  it('MCP generate_change_proposal: proposal.md is not written through a committed link', async () => {
    const { root, victim } = await plant('openspec/changes/add-x/proposal.md');
    await handleGenerateChangeProposal(root, 'add x', 'add-x').catch(() => undefined);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('panic-hotspots --write: the artifact is not written through a link or a linked directory', async () => {
    const report = { generated_from_events: 0, modules_observed: 0, hotspots: [] };
    const fileCase = await plant('.openlore/analysis/behavioral-hotspots.json');
    expect(() => writeHotspotArtifact(fileCase.root, report)).toThrow(/Path escape blocked/);
    expect(await readFile(fileCase.victim, 'utf-8')).toBe(VICTIM);

    const dirCase = await setup();
    await symlink(dirCase.outside, join(dirCase.root, '.openlore', 'analysis'));
    expect(() => writeHotspotArtifact(dirCase.root, report)).toThrow(/Path escape blocked/);
    expect(await readdir(dirCase.outside)).toEqual([]);
  });

  it('setup --panic off: the disabled sentinel is not written through a committed link', async () => {
    const { root, victim } = await plant('.openlore/panic-check-disabled');
    await writeFile(join(root, '.openlore', 'config.json'), JSON.stringify(getDefaultConfig('nodejs')));
    vi.spyOn(logger, 'success').mockImplementation(() => {});
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    await setPanicMode(root, 'off', false);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('spec snapshot: the snapshot is not written through a committed link', async () => {
    const { root, victim } = await plant('.openlore/analysis/spec-snapshot.json');
    await new SpecSnapshotGenerator(root).generate().catch(() => undefined);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('spec vector index: the table is not created through a linked vector-index directory', async () => {
    const { root, outside } = await setup();
    const analysisDir = join(root, '.openlore', 'analysis');
    await mkdir(analysisDir, { recursive: true });
    await symlink(outside, join(analysisDir, 'vector-index'));
    const specsDir = join(root, 'openspec', 'specs');
    await mkdir(join(specsDir, 'auth'), { recursive: true });
    await writeFile(join(specsDir, 'auth', 'spec.md'), '# Auth\n\n## Requirements\n\n### Requirement: Login\n\nThe system SHALL log a user in.\n');
    await expect(SpecVectorIndex.build(analysisDir, specsDir, null)).rejects.toThrow(/Path escape blocked/);
    expect(await readdir(outside)).toEqual([]);
  });

  it('telemetry: an event is not appended through a linked log file or directory', async () => {
    vi.stubEnv('OPENLORE_TELEMETRY', '1');
    try {
      const fileCase = await plant('.openlore/telemetry/cache.jsonl');
      emit(fileCase.root, 'cache', { event: 'cache_read' });
      expect(await readFile(fileCase.victim, 'utf-8')).toBe(VICTIM);

      const dirCase = await setup();
      await symlink(dirCase.outside, join(dirCase.root, '.openlore', 'telemetry'));
      emit(dirCase.root, 'cache', { event: 'cache_read' });
      expect(await readdir(dirCase.outside)).toEqual([]);

      // The ordinary case still writes.
      const plain = await setup();
      emit(plain.root, 'cache', { event: 'cache_read' });
      expect(await readFile(join(plain.root, '.openlore', 'telemetry', 'cache.jsonl'), 'utf-8')).toContain('cache_read');

      // A full log rotates, and the event lands in the fresh file: the size comes from the
      // descriptor that was opened, not from a second look at the path.
      const full = join(plain.root, '.openlore', 'telemetry', 'full.jsonl');
      await writeFile(full, '');
      await truncate(full, ROTATE_THRESHOLD_BYTES); // sparse: the size without the bytes
      emit(plain.root, 'full', { event: 'after_rotation' });
      expect((await stat(join(plain.root, '.openlore', 'telemetry', 'full.1.jsonl'))).size).toBe(ROTATE_THRESHOLD_BYTES);
      const fresh = await readFile(full, 'utf-8');
      expect(fresh.trim().split('\n')).toHaveLength(1);
      expect(fresh).toContain('after_rotation');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('one-shot build: no attempt stamp and no child when .openlore/runtime is linked outside', async () => {
    const { root, outside } = await setup();
    await symlink(outside, join(root, '.openlore', 'runtime'));
    const spawnProcess = vi.fn();
    const build = startDetachedIndexBuild(root, 'integrity-mismatched', { cliPath: '/nonexistent/cli.js', spawnProcess: spawnProcess as never });
    expect(build.state).toBe('unavailable');
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual([]);
  });

  it('graph store: a linked call-graph.db is refused on both open paths, and a dangling one creates nothing', async () => {
    const live = await plant('.openlore/analysis/call-graph.db');
    const liveDb = EdgeStore.dbPath(join(live.root, '.openlore', 'analysis'));
    expect(() => EdgeStore.openForAnalyze(liveDb)).toThrow(/Path escape blocked/);
    expect(() => EdgeStore.open(liveDb)).toThrow(/Path escape blocked/);
    expect(await readFile(live.victim, 'utf-8')).toBe(VICTIM);

    const dangling = await setup();
    await mkdir(join(dangling.root, '.openlore', 'analysis'));
    const danglingDb = EdgeStore.dbPath(join(dangling.root, '.openlore', 'analysis'));
    await symlink(join(dangling.outside, 'new.sqlite'), danglingDb);
    expect(() => EdgeStore.open(danglingDb)).toThrow(/Path escape blocked/);
    expect(() => EdgeStore.openForAnalyze(danglingDb)).toThrow(/Path escape blocked/);
    expect(await readdir(dangling.outside)).toEqual([]);
  });

  it("graph store and MCP root check: another repository's index is not served through a linked analysis directory", async () => {
    // Repository B has a real index; repository A commits `.openlore/analysis -> B's`.
    const b = await setup();
    await mkdir(join(b.root, '.openlore', 'analysis'));
    const bDb = EdgeStore.dbPath(join(b.root, '.openlore', 'analysis'));
    EdgeStore.openForAnalyze(bDb).close();

    const a = await setup();
    await symlink(join(b.root, '.openlore', 'analysis'), join(a.root, '.openlore', 'analysis'));
    expect(() => EdgeStore.open(EdgeStore.dbPath(join(a.root, '.openlore', 'analysis')))).toThrow(/Path escape blocked/);
    await expect(validateDirectory(a.root)).rejects.toThrow(/Path escape blocked/);

    // An ordinary repository, and an in-repository link, still pass.
    await expect(validateDirectory(b.root)).resolves.toBe(b.root);
    const inRepo = await setup();
    await mkdir(join(inRepo.root, 'state'));
    await symlink(join(inRepo.root, 'state'), join(inRepo.root, '.openlore', 'analysis'));
    await expect(validateDirectory(inRepo.root)).resolves.toBe(inRepo.root);
  });

  it('export scip / export bundle: the default output is not written through a committed link', async () => {
    const { root, outside } = await setup();
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    await handleAnalyzeCodebase(root, true);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.spyOn(logger, 'warning').mockImplementation(() => {});

    const scipVictim = join(outside, 'scip-target');
    await writeFile(scipVictim, VICTIM);
    await symlink(scipVictim, join(root, 'index.scip'));
    expect(await runScipExport({ projectRoot: root })).toBe(2);
    expect(await readFile(scipVictim, 'utf-8')).toBe(VICTIM);

    const bundleVictim = join(outside, 'bundle-target');
    await writeFile(bundleVictim, VICTIM);
    await symlink(bundleVictim, join(root, '.openlore', 'index-bundle.olbundle'));
    expect(await runBundleExport({ projectRoot: root })).toBe(2);
    expect(await readFile(bundleVictim, 'utf-8')).toBe(VICTIM);

    expect(error).toHaveBeenCalledWith(expect.stringMatching(/Path escape blocked/));
  });
});

/**
 * GHSA-jvvr-72fh-89gc, and the writers found when every write moved to the confined module. The
 * reported one deletes: the pruner unlinked every old `.json` file in the folder it was led to.
 */
describe.skipIf(process.platform === 'win32')('writers found by the confined-module migration', () => {
  const served = [{ file: 'a.md' }];
  const tokens = (root: string) => join(root, '.openlore', SESSION_LEDGER_DIR, 'tokens');
  /** Old enough for the pruner. */
  const age = async (path: string) => { const old = new Date(Date.now() - 30 * 24 * 3600 * 1000); await utimes(path, old, old); };

  it('lease tokens: a linked token folder receives no token and loses no file', async () => {
    const { issueLeaseToken } = await import('./lease-tokens.js');
    const { root, outside } = await setup();
    await writeFile(join(root, 'a.md'), '# a\n');
    // One victim with any name, and one with the name a token has.
    const names = ['package.json', 'lt_00000000000000000000.json'];
    for (const n of names) { await writeFile(join(outside, n), VICTIM); await age(join(outside, n)); }
    await mkdir(join(root, '.openlore', SESSION_LEDGER_DIR));
    await symlink(outside, tokens(root));

    expect(await issueLeaseToken(root, served)).toBeUndefined();

    expect((await readdir(outside)).sort()).toEqual([...names].sort());
  });

  it('lease tokens: the pruner deletes its own expired tokens only, and never through a file link', async () => {
    const { issueLeaseToken } = await import('./lease-tokens.js');
    const { root, outside } = await setup();
    await writeFile(join(root, 'a.md'), '# a\n');
    const victim = join(outside, 'target');
    await writeFile(victim, VICTIM);
    await age(victim);
    await mkdir(tokens(root), { recursive: true });
    const expired = 'lt_11111111111111111111.json';
    for (const n of [expired, 'committed.json']) { await writeFile(join(tokens(root), n), '{}'); await age(join(tokens(root), n)); }
    await symlink(victim, join(tokens(root), 'lt_22222222222222222222.json'));

    const token = await issueLeaseToken(root, served);

    expect(token).toMatch(/^lt_/);
    const left = await readdir(tokens(root));
    expect(left).toContain(`${token}.json`);
    expect(left).toContain('committed.json');
    expect(left).not.toContain(expired);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  });

  it('configuration: .openlore/config.json is not written through a link', async () => {
    const { writeOpenLoreConfig } = await import('./config-manager.js');
    const { root, outside } = await setup();
    await symlink(join(outside, 'created'), join(root, '.openlore', 'config.json'));
    await expect(writeOpenLoreConfig(root, getDefaultConfig('nodejs'))).rejects.toThrow(/Path escape blocked/);
    expect(await readdir(outside)).toEqual([]);
  });

  it('manifest emit: a linked .well-known folder is not written through', async () => {
    const { runManifestEmit } = await import('../../cli/manifest/emit.js');
    const { root, outside } = await setup();
    await writeFile(join(root, 'a.ts'), 'export function a() { return 1; }\n');
    await handleAnalyzeCodebase(root, true);
    await symlink(outside, join(root, '.well-known'));
    await expect(runManifestEmit({ projectRoot: root })).rejects.toThrow(/Path escape blocked/);
    expect(await readdir(outside)).toEqual([]);
  });

  it('code vector index: no table file is written through a link inside the index folder', async () => {
    const { VectorIndex } = await import('../analyzer/vector-index.js');
    const { root, outside } = await setup();
    const analysisDir = join(root, '.openlore', 'analysis');
    const node = {
      id: 'src/a.ts::f', name: 'f', filePath: 'src/a.ts', language: 'TypeScript',
      isAsync: false, startIndex: 0, endIndex: 10, fanIn: 0, fanOut: 0,
    } as never;
    await mkdir(join(analysisDir, 'vector-index', 'functions.lance'), { recursive: true });
    await symlink(outside, join(analysisDir, 'vector-index', 'functions.lance', 'data'));
    await VectorIndex.build(analysisDir, [node], [], new Set(), new Set(), null).catch(() => undefined);
    expect(await readdir(outside)).toEqual([]);
  });

  it('analysis ownership: a linked runtime folder beside a custom output directory is refused', async () => {
    const { acquireAnalysisOwnership } = await import('../runtime/analysis-ownership.js');
    const { root, outside } = await setup();
    await symlink(outside, join(root, 'runtime')); // the sibling of `analyze --output out`
    await expect(acquireAnalysisOwnership(root, join(root, 'out'))).rejects.toThrow(/Path escape blocked/);
    expect(await readdir(outside)).toEqual([]);

    // Without the link, a custom output directory still works.
    const plain = await setup();
    const owner = await acquireAnalysisOwnership(plain.root, join(plain.root, 'out'));
    expect(await readdir(join(plain.root, 'runtime'))).not.toEqual([]);
    if (owner.state !== 'owned') throw new Error(`unexpected state ${owner.state}`);
    await owner.release();
  });

  it('git hooks: the hook writer itself refuses a folder outside the repository', async () => {
    const { updateHookFile } = await import('../../cli/git-hooks.js');
    const { root, outside } = await setup();
    const result = await updateHookFile(root, join(outside, 'pre-commit'), () => '#!/bin/sh\n');
    expect(result).toMatchObject({ status: 'unavailable' });
    expect(await readdir(outside)).toEqual([]);
  });
});
