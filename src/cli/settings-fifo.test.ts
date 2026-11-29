/**
 * Trust bar (ROADMAP "Fix first"): a FIFO a hostile repository commits at `.claude/settings.json` or
 * `.openlore/config.json` hung `openlore status` and `doctor`. Every reader of those files now
 * refuses anything but a small regular file, without blocking.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectHookMoments } from './commands/status.js';
import { promptSubmittedOff } from './commands/orient.js';
import { assessHookWiring, repoWiresStep } from './install/hook-wiring-health.js';
import { assessWiring } from './install/wiring-scope.js';
import { readSettingsJson } from '../core/services/hook-session.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function repoWithFifos(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ol-fifo-')));
  dirs.push(root);
  mkdirSync(join(root, '.claude'));
  mkdirSync(join(root, '.openlore'));
  for (const f of ['.claude/settings.json', '.claude/settings.local.json', '.openlore/config.json', '.mcp.json']) execFileSync('mkfifo', [join(root, f)]);
  return root;
}

describe.skipIf(process.platform === 'win32')('settings readers never block on a FIFO', () => {
  it('each reader returns its "nothing here" answer', async () => {
    const root = repoWithFifos();
    expect(readSettingsJson(join(root, '.claude', 'settings.json'))).toBeUndefined();
    const home = mkdtempSync(join(tmpdir(), 'ol-fifo-home-'));
    dirs.push(home);
    expect(collectHookMoments(root, home).every(m => !m.wired && m.enabled)).toBe(true);
    expect(promptSubmittedOff(root)).toBe(false);
    expect((await assessHookWiring([join(root, '.claude', 'settings.json')])).hooks).toEqual([]);
    expect(repoWiresStep([root], 'hook after-tools')).toBe(false);
    await expect(assessWiring(root, mkdtempSync(join(tmpdir(), 'ol-fifo-home-')))).resolves.toBeDefined();
  }, 10_000);

  it('a regular settings file is still read, and a symlink to one is followed', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ol-settings-')));
    dirs.push(root);
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, 'real.json'), JSON.stringify({ hooks: { Stop: [{ _openloreHook: 'before-stop', hooks: [{ type: 'command', command: 'npx -y openlore hook before-stop' }] }] } }));
    const { symlinkSync } = await import('node:fs');
    symlinkSync(join(root, 'real.json'), join(root, '.claude', 'settings.json'));
    const home = mkdtempSync(join(tmpdir(), 'ol-settings-home-'));
    dirs.push(home);
    expect(collectHookMoments(root, home).find(m => m.moment === 'before-stop')?.wired).toBe(true);
  });
});
