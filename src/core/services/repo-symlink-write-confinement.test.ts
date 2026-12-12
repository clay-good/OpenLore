/**
 * A repository is untrusted input, and it can commit a symlink anywhere under `.openlore/` or
 * at `.gitignore`. None of OpenLore's writes there may follow such a link out of the repository.
 * Each case plants the link, runs the real writer, and checks the outside target is untouched.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistCertificate, type ImpactCertificate } from './mcp-handlers/impact-certificate.js';
import { recordAgentEdit, SESSION_LEDGER_DIR, AGENT_EDITS_FILE } from './session-ledger.js';
import { recordEdits } from './test-run-ledger.js';
import { addToGitignore, ensureGitignored } from './gitignore-manager.js';
import { handleAnalyzeCodebase } from './mcp-handlers/analysis.js';
import { runImport } from '../../cli/commands/import.js';
import { logger } from '../../utils/logger.js';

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
});
