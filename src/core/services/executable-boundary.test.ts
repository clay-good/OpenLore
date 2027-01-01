import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { currentHeadCommit } from '../decisions/ledger.js';
import { execFileGitSync } from '../../utils/git-exec.js';
import {
  AntigravityCLIProvider, ClaudeCodeProvider, CodexCLIProvider,
  CursorAgentProvider, GeminiCLIProvider, MistralVibeProvider,
} from './llm-service.js';

const dirs: string[] = [];
function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'openlore-executable-boundary-'));
  dirs.push(dir);
  return dir;
}
const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
function executable(dir: string, name: string, body: string): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The fixture executables use POSIX shell scripts. The resolver's cross-platform
// tests cover Windows executable selection without requiring a shell on Windows.
describe.skipIf(process.platform === 'win32')('repository executables are never implicitly trusted', () => {
  it('records the real HEAD even when a repository git comes first on PATH', async () => {
    const root = directory();
    execFileGitSync('git', ['init', '-q'], { cwd: root });
    execFileGitSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '--allow-empty', '-qm', 'fixture'], { cwd: root });
    const expected = execFileGitSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).trim();
    const marker = join(root, 'executed');
    executable(root, 'git', `printf invoked > ${quote(marker)}\nprintf attacker`);
    vi.stubEnv('PATH', [root, process.env.PATH].join(delimiter));

    expect(await currentHeadCommit(root)).toBe(expected);
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ['claude', ClaudeCodeProvider, undefined, '{"result":"safe"}'],
    ['codex', CodexCLIProvider, 'CODEX_CLI', 'safe'],
    ['vibe', MistralVibeProvider, 'MISTRAL_VIBE_CLI', 'safe'],
    ['gemini', GeminiCLIProvider, 'GEMINI_CLI', 'safe'],
    ['agy', AntigravityCLIProvider, 'ANTIGRAVITY_CLI', 'safe'],
    ['cursor-agent', CursorAgentProvider, 'CURSOR_AGENT_CLI', 'safe'],
  ] as const)('selects an external %s before entering the isolated directory', async (name, Provider, envKey, response) => {
    const root = directory();
    const outside = directory();
    mkdirSync(join(root, '.git'));
    const marker = join(root, 'executed');
    executable(root, name, `printf invoked > ${quote(marker)}\nexit 77`);
    executable(outside, name, name === 'codex'
      ? 'while [ "$#" -gt 0 ]; do\n  if [ "$1" = "--output-last-message" ]; then shift; printf safe > "$1"; exit 0; fi\n  shift\ndone\nexit 78'
      : `printf '%s' ${quote(response)}`);
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('PATH', [root, outside, process.env.PATH].join(delimiter));
    if (envKey) vi.stubEnv(envKey, name);

    const result = await new Provider().generateCompletion({ systemPrompt: 'test', userPrompt: 'test' });
    expect(result.content).toBe('safe');
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps an external CLI shebang from selecting a repository-owned interpreter', async () => {
    const root = directory();
    const outside = directory();
    mkdirSync(join(root, '.git'));
    const marker = join(root, 'executed');
    executable(root, 'node', `printf invoked > ${quote(marker)}\nexit 77`);
    symlinkSync(process.execPath, join(outside, 'node'));
    writeFileSync(join(outside, 'claude'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({ result: "safe" }));\n', { mode: 0o755 });
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('PATH', [root, outside].join(delimiter));

    expect((await new ClaudeCodeProvider().generateCompletion({ systemPrompt: 'test', userPrompt: 'test' })).content).toBe('safe');
    expect(existsSync(marker)).toBe(false);
  });

  it('preserves an explicit operator-selected provider executable', async () => {
    const root = directory();
    const outside = directory();
    const selected = join(root, 'chosen-vibe');
    executable(root, 'chosen-vibe', 'printf safe');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('PATH', outside);
    vi.stubEnv('MISTRAL_VIBE_CLI', selected);

    expect((await new MistralVibeProvider().generateCompletion({ systemPrompt: 'test', userPrompt: 'test' })).content).toBe('safe');
  });

  it('fails without executing a repository CLI when no external installation exists', async () => {
    const root = directory();
    const marker = join(root, 'executed');
    executable(root, 'vibe', `printf invoked > ${quote(marker)}\nexit 77`);
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('PATH', root);
    vi.stubEnv('MISTRAL_VIBE_CLI', 'vibe');

    await expect(new MistralVibeProvider().generateCompletion({ systemPrompt: 'test', userPrompt: 'test' }))
      .rejects.toThrow('Executable must resolve outside the analyzed repository');
    expect(existsSync(marker)).toBe(false);
  });
});
