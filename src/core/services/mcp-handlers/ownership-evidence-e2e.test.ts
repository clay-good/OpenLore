/**
 * Ownership evidence on a real analyzed repository (change: add-codeowners-ownership-evidence):
 * a real git diff, the real index, and the CODEOWNERS file on disk, through `blast_radius` and
 * `verify_change`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileGitSync } from '../../../utils/git-exec.js';
import { removeFixture } from '../file-briefing-fixture.js';
import { computeBlastRadius, type BlastRadiusBriefing } from './blast-radius.js';
import { handleVerifyChange } from './verify-change.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };
const git = (root: string, ...args: string[]) => String(execFileGitSync('git', args, { cwd: root, env: GIT_ENV }));
const write = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };

const caller = (name: string, up: string) => `import { normalize } from '${up}core/normalize.js';\n\nexport function ${name}(input: string): string {\n  return normalize(input) + '${name}';\n}\n`;
const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'ownership-fixture', private: true, type: 'module' }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', strict: true } }),
  // A hub: six functions in other files call it.
  'src/core/normalize.ts': 'export function normalize(input: string): string {\n  return input.trim();\n}\n',
  'src/api/routes.ts': caller('route', '../'),
  'src/api/auth.ts': caller('auth', '../'),
  'src/web/page.ts': caller('page', '../'),
  'src/web/form.ts': caller('form', '../'),
  'infra/deploy.ts': caller('deploy', '../src/'),
  'infra/boot.ts': caller('boot', '../src/'),
};
const CODEOWNERS = '# who owns what\n/src/api/ @org/api-team\n/src/web/ @org/web\n/infra/ @org/infra ops@example.com\n';

type Receipt = { error?: string; raiseTo?: string; items: Array<{ subject: string; check: string; finding?: { code: string; location?: { path: string } } }>; findings?: Array<{ code: string; subject: string; enforcementClass?: string }>; boundaries: string[] };

let root: string;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olown-')));
  const before = new Date(Date.now() - 60_000);
  for (const [rel, text] of Object.entries(BASE)) { write(root, rel, text); utimesSync(join(root, rel), before, before); }
  write(root, '.github/CODEOWNERS', CODEOWNERS);
  git(root, 'init', '-q', '-b', 'main');
  const { openloreInit } = await import('../../../api/init.js');
  const { openloreAnalyze } = await import('../../../api/analyze.js');
  const { withLoggerOptions } = await import('../../../utils/logger.js');
  await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));
  // The diff: the hub's body, and one file the api team owns.
  write(root, 'src/core/normalize.ts', 'export function normalize(input: string): string {\n  return input.trim().toLowerCase();\n}\n');
  write(root, 'src/api/routes.ts', caller('route', '../').replace("+ 'route'", "+ 'routes'"));
}, 240_000);

afterAll(() => { if (root) removeFixture(root); });

describe('ownership evidence on a real diff', () => {
  it('blast_radius names the owners of the changed files and of the affected callers, and the unowned hub', async () => {
    const b = await computeBlastRadius({ directory: root }) as BlastRadiusBriefing;
    expect((b as unknown as { error?: string }).error).toBeUndefined();
    // Not vacuous: the index really labels the changed function a hub.
    expect(b.impact.hubsTouched.map(h => h.symbol)).toContain('normalize');
    expect(b.ownership.status).toBe('assessed');
    expect(b.ownership.file).toBe('.github/CODEOWNERS');
    expect(b.ownership.owners).toEqual([
      { owner: '@org/api-team', changedFiles: 1, affectedCallerFiles: 1 },
      { owner: '@org/infra', changedFiles: 0, affectedCallerFiles: 2 },
      { owner: '@org/web', changedFiles: 0, affectedCallerFiles: 2 },
      { owner: 'ops@example.com', changedFiles: 0, affectedCallerFiles: 2 },
    ]);
    expect(b.ownership.uncovered).toEqual({ count: 1, files: ['src/core/normalize.ts'] });
    expect(b.ownership.findings?.map(f => [f.code, f.subject, f.enforcementClass])).toEqual([
      ['unowned-critical-path', 'normalize (src/core/normalize.ts)', 'advisory'],
    ]);
    expect(b.caveats.join(' ')).not.toMatch(/Ownership/);
  }, 120_000);

  it('verify_change shows the "raise to" line and the finding as an item', async () => {
    const r = await handleVerifyChange({ directory: root }) as unknown as Receipt;
    expect(r.error).toBeUndefined();
    expect(r.raiseTo).toBe('raise to: `@org/api-team` (1 changed file, callers affected), `@org/infra` (callers affected), `@org/web` (callers affected), `ops@example.com` (callers affected)');
    const item = r.items.find(i => i.finding?.code === 'unowned-critical-path');
    expect(item).toMatchObject({ check: 'blast_radius', finding: { location: { path: 'src/core/normalize.ts' } } });
    expect(r.findings?.filter(f => f.code === 'unowned-critical-path')).toHaveLength(1);
  }, 120_000);

  it('a rule that covers the hub removes the finding; a GitLab file and a missing file name no owner', async () => {
    write(root, '.github/CODEOWNERS', `${CODEOWNERS}/src/core/ @org/core\n`);
    const covered = await computeBlastRadius({ directory: root }) as BlastRadiusBriefing;
    expect(covered.ownership.findings).toBeUndefined();
    expect(covered.ownership.owners?.[0]).toEqual({ owner: '@org/api-team', changedFiles: 1, affectedCallerFiles: 1 });
    expect(covered.ownership.owners).toContainEqual({ owner: '@org/core', changedFiles: 1, affectedCallerFiles: 0 });
    // The diff now changes CODEOWNERS itself, and says whose copy GitHub applies.
    expect(covered.caveats.join(' ')).toMatch(/This diff changes \.github\/CODEOWNERS/);

    write(root, '.github/CODEOWNERS', `[Backend] @org/core\n${CODEOWNERS}`);
    const gitlab = await handleVerifyChange({ directory: root }) as unknown as Receipt;
    expect(gitlab.raiseTo).toBeUndefined();
    expect(gitlab.findings?.some(f => f.code === 'unowned-critical-path') ?? false).toBe(false);
    expect(gitlab.boundaries.join(' ')).toMatch(/Ownership was not assessed: \.github\/CODEOWNERS uses GitLab section syntax/);

    rmSync(join(root, '.github/CODEOWNERS'));
    const none = await computeBlastRadius({ directory: root }) as BlastRadiusBriefing;
    expect(none.ownership).toEqual({ status: 'no-codeowners', summary: 'not assessed (no CODEOWNERS)' });
    expect(none.ownership.findings).toBeUndefined();
  }, 240_000);
});
