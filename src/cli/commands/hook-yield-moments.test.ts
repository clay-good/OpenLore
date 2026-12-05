/**
 * Each hook moment records the lines it printed, with what they name (change:
 * add-pushed-evidence-yield). The checks are mocked; the session record is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Record that this session already had a hook, without a dirty-file record: what it changed is then
 * NOT KNOWN, so the stop reports every item it computes, which is what these tests are about
 * (change: make-stop-quiet-and-fast).
 */
async function priorHook(root: string, session = 's1'): Promise<void> {
  const { readSession, writeSession } = await import('../../core/services/hook-session.js');
  await writeSession(root, session, readSession(root, session));
}


const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };
const dirs: string[] = [];
function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'olhookyield-')));
  dirs.push(root);
  mkdirSync(join(root, '.openlore'));
  writeFileSync(join(root, '.openlore', 'config.json'), '{}');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'f.ts'), 'export function f() { return 1; }\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: GIT_ENV });
  execFileSync('git', ['add', '-A'], { cwd: root, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root, env: GIT_ENV });
  return root;
}
const payload = (root: string, extra: Record<string, unknown> = {}) => JSON.stringify({ session_id: 's1', cwd: root, ...extra });

beforeEach(() => { vi.resetModules(); });
afterEach(() => {
  for (const m of MOCKED) vi.doUnmock(m);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const MOCKED = [
  '../../core/services/mcp-handlers/handoff.js', '../../core/services/mcp-handlers/verify-change.js', '../../core/services/mcp-handlers/service-contract.js',
  '../../core/services/mcp-handlers/public-surface.js', '../../core/services/mcp-handlers/test-impact.js',
  '../../core/services/mcp-handlers/utils.js', '../../core/services/test-run-ledger.js', '../../core/drift/git-diff.js',
];

async function pushed(root: string) {
  const { readSession } = await import('../../core/services/hook-session.js');
  return Object.values(readSession(root, 's1').pushed ?? {});
}

describe('after-compact', () => {
  it('records the touched line with its symbols, and a test named by its path', async () => {
    vi.doMock('../../core/services/mcp-handlers/handoff.js', async (orig) => ({
      ...(await orig<typeof import('../../core/services/mcp-handlers/handoff.js')>()),
      handleGetHandoffBriefing: async () => ({
        inFlight: true,
        touched: [{ symbol: 'f', file: 'src/f.ts', callers: 1 }],
        testsToRun: [{ test: '*', file: 'src/f.test.ts' }, { test: 'by name only', file: 'src/g.test.ts' }],
      }),
    }));
    const root = repo();
    const { runHook } = await import('./hook.js');
    const r = await runHook('after-compact', payload(root, { hook_event_name: 'SessionStart', source: 'compact' }));
    expect(r.stdout).toContain('Touched: f (src/f.ts)');
    expect(await pushed(root)).toMatchObject([
      { moment: 'after-compact', kind: 'handoff-touched', files: ['src/f.ts'], symbols: [{ name: 'f', file: 'src/f.ts' }] },
      { moment: 'after-compact', kind: 'handoff-tests', tests: ['src/f.test.ts'] },
    ]);
  });
});

describe('before-stop', () => {
  function mockStop(prefix: string, surface: { file: string; consumers: string[] }, contract?: { changed: string; location: string }): void {
    // The real receipt's shape: public-surface names its file by repository path, its consumers and
    // the service-contract location root-relative.
    vi.doMock('../../core/services/mcp-handlers/verify-change.js', () => ({ handleVerifyChange: async () => ({ items: [
      { subject: `exported f (${surface.file}) removed: breaks export-removed`, check: 'public_surface', severity: 'error', nextAction: 'Used in this repository.',
        finding: { code: 'export-removed', subject: `${surface.file}::f`, discriminator: 'was f()', location: { path: surface.file } }, consumers: surface.consumers },
      ...(contract ? [{ subject: 'operation GET /items removed', check: 'service_contract', severity: 'error', nextAction: 'Clients may fail.',
        finding: { code: 'contract-breaking', subject: 'GET /items', discriminator: 'removed', location: { path: contract.location } } }] : []),
    ], findings: [] }) }));
    vi.doMock('../../core/drift/git-diff.js', async (orig) => ({
      ...(await orig<typeof import('../../core/drift/git-diff.js')>()),
      getRepoPrefix: async () => prefix,
      getChangedFiles: async () => ({ files: [{ path: surface.file }, ...(contract ? [{ path: contract.changed }] : [])] }),
    }));
    vi.doMock('../../core/services/test-run-ledger.js', async (orig) => ({
      ...(await orig<typeof import('../../core/services/test-run-ledger.js')>()),
      editsAfterLastRun: async () => ({ kind: 'after-run', lastRun: { command: 'npx vitest run', at: Date.now() - 1000, exit: 0 }, symbols: [{ name: 'f', file: 'src/f.ts' }] }),
    }));
    vi.doMock('../../core/services/mcp-handlers/utils.js', async (orig) => ({
      ...(await orig<typeof import('../../core/services/mcp-handlers/utils.js')>()),
      readCachedContext: async () => ({ callGraph: { nodes: [{ name: 'f' }] } }),
    }));
    vi.doMock('../../core/services/mcp-handlers/test-impact.js', () => ({
      handleSelectTests: async () => ({ selectedTests: [{ test: 'a', file: 'src/f.test.ts' }] }),
    }));
  }

  it('records the test-runs line with the test files it names, and the public-surface line', async () => {
    mockStop('', { file: 'src/f.ts', consumers: ['src/g.ts'] });
    const root = repo();
    const { runHook } = await import('./hook.js');
    // The export is handed back to the agent; the test-run line is the user's, beside it.
    await priorHook(root);
    const out = JSON.parse((await runHook('before-stop', payload(root))).stdout) as { reason: string; systemMessage: string };
    expect(out.reason).toContain('exported f (src/f.ts) removed');
    expect(out.reason).not.toContain('Tests that reach them');
    expect(out.systemMessage).toContain('Tests that reach them: src/f.test.ts › a');
    const lines = await pushed(root);
    expect(lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ moment: 'before-stop', kind: 'test-runs', tests: ['src/f.test.ts'], files: [] }),
      expect.objectContaining({ moment: 'before-stop', kind: 'public-surface', files: ['src/f.ts', 'src/g.ts'], symbols: [{ name: 'f', file: 'src/f.ts' }] }),
    ]));
  });

  it('in a monorepo root, records root-relative paths for each certificate (rounds 3, 4)', async () => {
    // public-surface names its file by repository path; its consumers and the service-contract
    // location are root-relative already.
    mockStop('packages/app/', { file: 'packages/app/src/f.ts', consumers: ['src/g.ts'] }, { changed: 'packages/app/openapi.yaml', location: 'openapi.yaml' });
    const root = repo();
    const { runHook } = await import('./hook.js');
    await priorHook(root);
    const out = JSON.parse((await runHook('before-stop', payload(root))).stdout) as { reason: string };
    expect(out.reason).toContain('operation GET /items removed');
    const lines = await pushed(root);
    expect(lines.find(l => l.kind === 'public-surface')).toMatchObject({ files: ['src/f.ts', 'src/g.ts'], symbols: [{ name: 'f', file: 'src/f.ts' }] });
    expect(lines.find(l => l.kind === 'service-contract')).toMatchObject({ moment: 'before-stop', files: ['openapi.yaml'] });
  });
});
