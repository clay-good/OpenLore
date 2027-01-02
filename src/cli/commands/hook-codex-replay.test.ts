/**
 * Codex replay: the real hook, run on payloads built from Codex's hook documentation (change:
 * serve-every-client-from-one-core, task 5.1). No Codex session ran: these tests are what makes a
 * Codex moment `replayed` in the client support table (`client-support.ts`), never `live`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runHook } from './hook.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };
function repo(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'olcodexreplay-')));
  dirs.push(root);
  mkdirSync(join(root, '.openlore'));
  writeFileSync(join(root, '.openlore', 'config.json'), '{}');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: GIT_ENV });
  execFileSync('git', ['add', '-A'], { cwd: root, env: GIT_ENV });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root, env: GIT_ENV });
  return root;
}
const context = (stdout: string) => (JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput;

describe('Codex replay (documented payloads; no live session)', () => {
  const TEST = "import { f } from './f';\nit('a', () => { expect(f()).toBe(1); });\nit('b', () => { expect(f()).toBe(2); });\n";

  it('Codex after-tools: an applied patch that skips a test is stated on PostToolUse', async () => {
    const root = repo({ 'src/f.ts': 'export function f() { return 1; }\n', 'src/f.test.ts': TEST });
    // PostToolUse runs after Codex applied the patch: the file already holds the new text.
    writeFileSync(join(root, 'src/f.test.ts'), TEST.replace("it('b'", "it.skip('b'"));
    const patch = "*** Begin Patch\n*** Update File: src/f.test.ts\n@@\n-it('b', () => { expect(f()).toBe(2); });\n+it.skip('b', () => { expect(f()).toBe(2); });\n*** End Patch";
    const r = await runHook('after-tools', JSON.stringify({ session_id: 'cx-after', cwd: root, hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: patch }, tool_response: 'Success. Updated the following files:\nM src/f.test.ts' }), { harness: 'codex' });
    const c = context(r.stdout);
    expect(c.hookEventName).toBe('PostToolUse');
    expect(c.additionalContext).toContain('`it.skip` was added to test `b`');
  });

  it('Codex after-compact: a SessionStart with source compact gets the handoff of the work in flight', async () => {
    const root = repo({ 'src/f.ts': 'export function f() { return 1; }\n' });
    writeFileSync(join(root, 'src/f.ts'), 'export function f() { return 2; }\n');
    const r = await runHook('after-compact', JSON.stringify({ session_id: 'cx-compact', cwd: root, hook_event_name: 'SessionStart', source: 'compact' }), { harness: 'codex' });
    const c = context(r.stdout);
    expect(c.hookEventName).toBe('SessionStart');
    expect(c.additionalContext).toContain('Uncommitted: 0 staged, 1 unstaged');
  });
});

describe('Gemini replay (documented payloads; no live session)', () => {
  it('Gemini AfterTool replace: states a skipped test through the shared findings', async () => {
    const test = "import { f } from './f';\nit('b', () => { expect(f()).toBe(2); });\n";
    const root = repo({ 'src/f.ts': 'export function f() { return 1; }\n', 'src/f.test.ts': test });
    writeFileSync(join(root, 'src/f.test.ts'), test.replace("it('b'", "it.skip('b'"));
    const r = await runHook('after-tools', JSON.stringify({ session_id: 'gm-after', cwd: root, hook_event_name: 'AfterTool', tool_name: 'replace', tool_input: { file_path: join(root, 'src/f.test.ts'), old_string: "it('b'", new_string: "it.skip('b'" }, tool_response: { llmContent: 'File modified.', returnDisplay: 'File modified.' } }), { harness: 'gemini' });
    const c = context(r.stdout);
    expect(c.hookEventName).toBeUndefined();
    expect(c.additionalContext).toContain('`it.skip` was added to test `b`');
  });
});
