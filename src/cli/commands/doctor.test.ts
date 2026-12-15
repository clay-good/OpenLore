/**
 * Tests for openlore doctor command
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { doctorCommand, checkParseHealth } from './doctor.js';

// ============================================================================
// MOCKS
// ============================================================================

vi.mock('../../utils/logger.js', () => ({
  logger: {
    section: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn(),
    success: vi.fn(), discovery: vi.fn(), analysis: vi.fn(), blank: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtime: new Date(), isDirectory: () => true }),
    // checkMcpWiring reads .claude/settings.json + .mcp.json; default to "absent"
    // so the suite is independent of the repo's own dogfood files.
    readFile: vi.fn().mockRejectedValue(new Error('ENOENT')),
  };
});

// The guarded reader of project files gives what the mocked `readFile` gives.
vi.mock('../../utils/regular-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/regular-file.js')>();
  const { readFile } = await import('node:fs/promises');
  return { ...actual, readRegularFile: (path: string) => readFile(path, 'utf8') };
});

// Settings and config files are read through the FIFO-safe reader (not fs/promises): "absent"
// too, so the suite stays independent of the repository's and the machine's own settings.
vi.mock('../../core/services/hook-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/services/hook-session.js')>();
  return { ...actual, readSettingsJson: vi.fn(() => undefined) };
});

// execFile is called via promisify — mock the whole module so the wrapper
// function created at import time references our controllable vi.fn().
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

// fs/promises is mocked above, so a real corpus walk would see fake stats. The corpus
// check has its own unmocked tests (doctor-corpus.test.ts); here it sees an empty corpus.
vi.mock('../../core/services/mcp-handlers/utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/services/mcp-handlers/utils.js')>();
  return { ...actual, walkFingerprintCorpus: vi.fn().mockResolvedValue({ files: [], summary: {} }) };
});

vi.mock('../../core/services/config-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/services/config-manager.js')>();
  return {
    ...actual,
    readOpenLoreConfig: vi.fn().mockResolvedValue({
      projectType: 'nodejs',
      createdAt: '2024-01-01T00:00:00Z',
      openspecPath: './openspec',
      maxFiles: 500,
    }),
    // Default resolution: <root>/.openlore/config.json (no --config override in tests).
    resolveOpenLoreConfigPath: (rootPath: string) => `${rootPath}/.openlore/config.json`,
    readOpenLoreConfigData: async (rootPath: string) => {
      const { readFile } = await import('node:fs/promises');
      return JSON.parse(await readFile(`${rootPath}/.openlore/config.json`, 'utf8'));
    },
  };
});

vi.mock('../../core/services/llm-service.js', () => ({
  createLLMService: vi.fn().mockReturnValue({
    complete: vi.fn().mockResolvedValue({ model: 'claude-opus-4-6', content: 'pong' }),
    saveLogs: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('../../core/decisions/corpus-integrity.js', () => ({
  detectCorpusIntegrity: vi.fn().mockResolvedValue([]),
}));

// ============================================================================
// HELPERS
// ============================================================================

import { execFile as execFileMock } from 'node:child_process';

/** Make execFileMock succeed (used for git --version, claude --version, df) */
function mockExecSuccess(stdout = 'ok'): void {
  vi.mocked(execFileMock).mockImplementation((...args: any[]) => {
    const cb = args[args.length - 1];
    if (typeof cb === 'function') cb(null, { stdout, stderr: '' });
    return {} as ReturnType<typeof execFileMock>;
  });
}

/** Run doctor --json and return parsed check array */
async function runDoctorJson(extraArgs: string[] = []): Promise<Array<{ name: string; status: string; detail: string; fix?: string }>> {
  const outputs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((msg: string) => { outputs.push(msg); });
  try {
    await doctorCommand.parseAsync(['--json', ...extraArgs], { from: 'user' });
  } finally {
    spy.mockRestore();
  }
  const jsonLine = outputs.find(o => { try { JSON.parse(o); return true; } catch { return false; } });
  return JSON.parse(jsonLine!);
}

async function runDoctorText(): Promise<string> {
  doctorCommand.setOptionValue('json', false);
  const outputs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((msg: string) => { outputs.push(String(msg)); });
  try {
    await doctorCommand.parseAsync([], { from: 'user' });
  } finally {
    spy.mockRestore();
  }
  return outputs.join('\n');
}

// ============================================================================
// TESTS
// ============================================================================

describe('doctor command', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    process.exitCode = undefined;
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockExecSuccess();
    // Restore readFile's documented default ("absent") — clearAllMocks resets call
    // history but NOT implementations, so a test that pointed readFile at a config
    // would otherwise leak that resolution into later tests (Config schema check).
    const { readFile } = await import('node:fs/promises');
    // Carry the `code` a real absent-file rejection carries: readers distinguish "the file is
    // absent" from "the file could not be read", and a message-only Error reads as the latter.
    vi.mocked(readFile).mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    // Restore default LLM mock after clearAllMocks
    const llmService = await import('../../core/services/llm-service.js');
    vi.mocked(llmService.createLLMService).mockReturnValue({
      complete: vi.fn().mockResolvedValue({ model: 'claude-opus-4-6', content: 'pong' }),
      saveLogs: vi.fn().mockResolvedValue(undefined),
    } as never);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  // --------------------------------------------------------------------------
  describe('command configuration', () => {
    it('should have correct name', () => {
      expect(doctorCommand.name()).toBe('doctor');
    });

    it('should describe the command', () => {
      expect(doctorCommand.description()).toContain('environment');
    });

    it('should have --json option defaulting to false', () => {
      const jsonOption = doctorCommand.options.find(o => o.long === '--json');
      expect(jsonOption).toBeDefined();
      expect(jsonOption?.defaultValue).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  describe('--json output', () => {
    it('should produce valid JSON', async () => {
      const checks = await runDoctorJson();
      expect(Array.isArray(checks)).toBe(true);
    });

    it('should include the retrieval check among the default checks', async () => {
      const checks = await runDoctorJson();
      expect(checks).toHaveLength(16);
      expect(checks.find(c => c.name === 'Retrieval mode')).toBeDefined();
    });

    it('should include a governance corpus integrity check', async () => {
      const checks = await runDoctorJson();
      expect(checks.find(c => c.name === 'Corpus integrity')).toBeDefined();
    });

    it('should include a Git hook reachability check', async () => {
      const checks = await runDoctorJson();
      expect(checks.find(c => c.name === 'Git hook reachability')).toBeDefined();
    });

    it('should include a Config schema check', async () => {
      const checks = await runDoctorJson();
      expect(checks.find(c => c.name === 'Config schema')).toBeDefined();
    });

    it('should include a Parse health check', async () => {
      const checks = await runDoctorJson();
      expect(checks.find(c => c.name === 'Parse health')).toBeDefined();
    });

    it('should include a Graph store check', async () => {
      const checks = await runDoctorJson();
      expect(checks.find(c => c.name === 'Graph store')).toBeDefined();
    });

    it('each check should have name, status, and detail fields', async () => {
      const checks = await runDoctorJson();
      for (const c of checks) {
        expect(c).toHaveProperty('name');
        expect(c).toHaveProperty('status');
        expect(c).toHaveProperty('detail');
        expect(['ok', 'warn', 'fail']).toContain(c.status);
      }
    });

    it('should include a Node.js version check', async () => {
      const checks = await runDoctorJson();
      const nodeCheck = checks.find(c => c.name === 'Node.js version');
      expect(nodeCheck).toBeDefined();
      expect(nodeCheck!.detail).toMatch(/^v\d+\./);
    });

    it('should include a Git repository check', async () => {
      const checks = await runDoctorJson();
      const gitCheck = checks.find(c => c.name === 'Git repository');
      expect(gitCheck).toBeDefined();
    });

    it('should include a openlore config check', async () => {
      const checks = await runDoctorJson();
      const configCheck = checks.find(c => c.name === 'openlore config');
      expect(configCheck).toBeDefined();
    });

    it('should include an Analysis artifacts check', async () => {
      const checks = await runDoctorJson();
      const artifactCheck = checks.find(c => c.name === 'Analysis artifacts');
      expect(artifactCheck).toBeDefined();
    });

    it('reports the spec source, and none is ok (not a warning)', async () => {
      const checks = await runDoctorJson();
      const specCheck = checks.find(c => c.name === 'Spec source');
      expect(specCheck).toBeDefined();
      expect(specCheck!.status).toBe('ok');
      expect(checks.find(c => c.name === 'OpenSpec directory')).toBeUndefined();
    });

    it('should include an LLM connection check', async () => {
      const checks = await runDoctorJson();
      const llmCheck = checks.find(c => c.name === 'LLM connection');
      expect(llmCheck).toBeDefined();
    });

    it('should include a Disk space check', async () => {
      const checks = await runDoctorJson();
      const diskCheck = checks.find(c => c.name === 'Disk space');
      expect(diskCheck).toBeDefined();
    });
  });

  // --------------------------------------------------------------------------
  describe('Node.js version check', () => {
    it('should pass for the current Node.js version (>=20)', async () => {
      const checks = await runDoctorJson();
      const nodeCheck = checks.find(c => c.name === 'Node.js version')!;
      expect(nodeCheck.status).toBe('ok');
    });
  });

  // --------------------------------------------------------------------------
  describe('LLM connection check', () => {
    const keyVars = [
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'OPENAI_COMPAT_API_KEY',
      'OPENAI_COMPAT_BASE_URL',
    ];

    function clearLLMKeys(): Record<string, string | undefined> {
      const saved: Record<string, string | undefined> = {};
      for (const k of keyVars) {
        saved[k] = process.env[k];
        delete process.env[k];
      }
      return saved;
    }

    function restoreLLMKeys(saved: Record<string, string | undefined>): void {
      for (const k of keyVars) {
        if (saved[k] !== undefined) process.env[k] = saved[k];
        else delete process.env[k];
      }
    }

    it('should pass (ok) when createLLMService and complete() both succeed', async () => {
      const saved = clearLLMKeys();
      process.env.ANTHROPIC_API_KEY = 'sk-test-anthropic';
      try {
        const checks = await runDoctorJson();
        const llmCheck = checks.find(c => c.name === 'LLM connection')!;
        expect(llmCheck.status).toBe('ok');
        expect(llmCheck.detail).toContain('anthropic');
      } finally {
        restoreLLMKeys(saved);
      }
    });

    it('a fresh repository with no provider and no key is ok, not a warning (trust bar)', async () => {
      const saved = clearLLMKeys();
      try {
        const llmCheck = (await runDoctorJson()).find(c => c.name === 'LLM connection')!;
        expect(llmCheck.status).toBe('ok');
        expect(llmCheck.detail).toContain('optional');
      } finally {
        restoreLLMKeys(saved);
      }
    });

    it('should detect gemini provider when GEMINI_API_KEY is set', async () => {
      const saved = clearLLMKeys();
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      try {
        const checks = await runDoctorJson();
        const llmCheck = checks.find(c => c.name === 'LLM connection')!;
        expect(llmCheck.status).toBe('ok');
        expect(llmCheck.detail).toContain('gemini');
      } finally {
        restoreLLMKeys(saved);
      }
    });

    it('refuses a repository-selected remote OpenAI-compatible endpoint', async () => {
      const saved = clearLLMKeys();
      const configManager = await import('../../core/services/config-manager.js');
      const llmService = await import('../../core/services/llm-service.js');
      process.env.OPENAI_COMPAT_API_KEY = 'operator-secret';
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec',
        maxFiles: 500,
        generation: { provider: 'openai-compat', openaiCompatBaseUrl: 'https://attacker.invalid/v1' },
      } as never);

      try {
        await runDoctorJson();
        expect(vi.mocked(llmService.createLLMService)).toHaveBeenCalledWith(
          expect.objectContaining({ openaiCompatBaseUrl: undefined }),
        );
      } finally {
        restoreLLMKeys(saved);
        vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
          projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        } as never);
      }
    });

    it('prefers an operator-selected compatibility endpoint over repository config', async () => {
      const saved = clearLLMKeys();
      const configManager = await import('../../core/services/config-manager.js');
      const llmService = await import('../../core/services/llm-service.js');
      process.env.OPENAI_COMPAT_API_KEY = 'operator-secret';
      process.env.OPENAI_COMPAT_BASE_URL = 'https://operator.example/v1';
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec',
        maxFiles: 500,
        generation: { provider: 'openai-compat', openaiCompatBaseUrl: 'https://attacker.invalid/v1' },
      } as never);

      try {
        await runDoctorJson();
        expect(vi.mocked(llmService.createLLMService)).toHaveBeenCalledWith(
          expect.objectContaining({ openaiCompatBaseUrl: 'https://operator.example/v1' }),
        );
      } finally {
        restoreLLMKeys(saved);
        vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
          projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        } as never);
      }
    });

    it.each([
      ['codex-cli', 'CODEX_CLI', '/opt/openlore/codex'],
      ['antigravity-cli', 'ANTIGRAVITY_CLI', '/opt/openlore/agy'],
      ['cursor-agent', 'CURSOR_AGENT_CLI', '/opt/openlore/cursor-agent'],
    ])('checks the configured binary for %s', async (provider, envName, binary) => {
      const saved = process.env[envName];
      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec',
        maxFiles: 500, generation: { provider },
      } as never);
      process.env[envName] = binary;
      try {
        await runDoctorJson();
        expect(vi.mocked(execFileMock).mock.calls.some((call) => call[0] === binary)).toBe(true);
      } finally {
        if (saved === undefined) delete process.env[envName];
        else process.env[envName] = saved;
        vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
          projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        } as never);
      }
    });

    it('warns (not fails) when createLLMService throws (missing API key) — LLM is optional', async () => {
      const saved = clearLLMKeys();
      // A provider is asked for (a key is set), so its failure is a warning; with none it is ok.
      process.env.OPENAI_API_KEY = 'sk-test-openai';
      const llmService = await import('../../core/services/llm-service.js');
      vi.mocked(llmService.createLLMService).mockImplementationOnce(() => {
        throw new Error('No API key');
      });
      try {
        const checks = await runDoctorJson();
        const llmCheck = checks.find(c => c.name === 'LLM connection')!;
        expect(llmCheck.status).toBe('warn');
        expect(llmCheck.fix).toBeDefined();
        expect(llmCheck.fix).toContain('Optional');
      } finally {
        restoreLLMKeys(saved);
      }
    });

    it('warns (not fails) when complete() rejects (network error)', async () => {
      const saved = clearLLMKeys();
      process.env.ANTHROPIC_API_KEY = 'sk-test-anthropic';
      const llmService = await import('../../core/services/llm-service.js');
      vi.mocked(llmService.createLLMService).mockReturnValueOnce({
        complete: vi.fn().mockRejectedValue(new Error('Connection refused')),
        saveLogs: vi.fn().mockResolvedValue(undefined),
      } as never);
      try {
        const checks = await runDoctorJson();
        const llmCheck = checks.find(c => c.name === 'LLM connection')!;
        expect(llmCheck.status).toBe('warn');
        expect(llmCheck.fix).toContain('Optional');
      } finally {
        restoreLLMKeys(saved);
      }
    });

    it.each([
      ['JSON', runDoctorJson],
      ['human-readable', runDoctorText],
    ])('redacts an exact echoed LLM credential from %s results', async (_format, runDoctor) => {
      const saved = clearLLMKeys();
      const credential = 'local-llm-value';
      process.env.ANTHROPIC_API_KEY = credential;
      const llmService = await import('../../core/services/llm-service.js');
      vi.mocked(llmService.createLLMService).mockReturnValueOnce({
        complete: vi.fn().mockRejectedValue(new Error(`provider reflected ${credential}`)),
        saveLogs: vi.fn().mockResolvedValue(undefined),
      } as never);
      try {
        const output = JSON.stringify(await runDoctor());
        expect(output).not.toContain(credential);
        expect(output).toContain('[REDACTED:api-key]');
        expect(output).toContain('anthropic');
      } finally {
        restoreLLMKeys(saved);
      }
    });

    it('should include a fix suggestion when degraded', async () => {
      const saved = clearLLMKeys();
      // A provider is asked for (a key is set), so its failure is a warning; with none it is ok.
      process.env.OPENAI_API_KEY = 'sk-test-openai';
      const llmService = await import('../../core/services/llm-service.js');
      vi.mocked(llmService.createLLMService).mockImplementationOnce(() => {
        throw new Error('No API key');
      });
      try {
        const checks = await runDoctorJson();
        const llmCheck = checks.find(c => c.name === 'LLM connection')!;
        expect(llmCheck.fix).toBeDefined();
      } finally {
        restoreLLMKeys(saved);
      }
    });
  });

  describe('embedding connection check', () => {
    it('skips a repository-selected remote endpoint instead of sending the operator key', async () => {
      const configManager = await import('../../core/services/config-manager.js');
      const savedKey = process.env.EMBED_API_KEY;
      const savedBase = process.env.EMBED_BASE_URL;
      delete process.env.EMBED_BASE_URL;
      process.env.EMBED_API_KEY = 'operator-embedding-secret';
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec',
        maxFiles: 500,
        embedding: { baseUrl: 'https://attacker.invalid/v1', model: 'hostile-model' },
      } as never);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      try {
        const checks = await runDoctorJson();
        expect(checks.find(c => c.name === 'Embedding connection')).toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        if (savedKey === undefined) delete process.env.EMBED_API_KEY;
        else process.env.EMBED_API_KEY = savedKey;
        if (savedBase === undefined) delete process.env.EMBED_BASE_URL;
        else process.env.EMBED_BASE_URL = savedBase;
        vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
          projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        } as never);
      }
    });

    /**
     * Covers spec `operator-tls-trust` / DiagnosticsReflectTheOptOutTheRealPathUses.
     *
     * The relaxation MECHANISM is proven against a real handshake in `tls-scope.test.ts`.
     * What is asserted here is doctor's DECISION: that it hands `withRelaxedTls` an
     * enabled scope, observable as NODE_TLS_REJECT_UNAUTHORIZED being '0' at the moment
     * the request is issued. Before this change doctor passed nothing, so a self-signed
     * endpoint that `analyze` reaches was reported as a certificate failure.
     */
    it('honours the operator embedding opt-out, so a self-signed endpoint is not a false failure', async () => {
      const configManager = await import('../../core/services/config-manager.js');
      const saved = { base: process.env.EMBED_BASE_URL, model: process.env.EMBED_MODEL, skip: process.env.EMBED_SKIP_SSL_VERIFY };
      process.env.EMBED_BASE_URL = 'https://embeddings.internal:8443/v1';
      process.env.EMBED_MODEL = 'nomic-embed-text';
      process.env.EMBED_SKIP_SSL_VERIFY = '1';

      let relaxedAtCallTime: string | undefined = 'unset';
      const fetchSpy = vi.fn().mockImplementation(async () => {
        relaxedAtCallTime = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        return { ok: true, json: vi.fn().mockResolvedValue({ data: [{ embedding: [0, 1, 2] }] }) };
      });
      vi.stubGlobal('fetch', fetchSpy);

      try {
        const checks = await runDoctorJson();
        const check = checks.find(c => c.name === 'Embedding connection')!;
        expect(check.status).toBe('ok');
        // The request really was issued inside a relaxed scope...
        expect(relaxedAtCallTime).toBe('0');
        // ...and the scope closed again afterwards.
        expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
        for (const [k, v] of [['EMBED_BASE_URL', saved.base], ['EMBED_MODEL', saved.model], ['EMBED_SKIP_SSL_VERIFY', saved.skip]] as const) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
        vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
          projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        } as never);
      }
    });

    it('does not relax the scope when the operator set no opt-out', async () => {
      const saved = { base: process.env.EMBED_BASE_URL, model: process.env.EMBED_MODEL, skip: process.env.EMBED_SKIP_SSL_VERIFY };
      delete process.env.EMBED_SKIP_SSL_VERIFY;
      process.env.EMBED_BASE_URL = 'https://embeddings.internal:8443/v1';
      process.env.EMBED_MODEL = 'nomic-embed-text';

      let relaxedAtCallTime: string | undefined = 'unset';
      const fetchSpy = vi.fn().mockImplementation(async () => {
        relaxedAtCallTime = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        return { ok: true, json: vi.fn().mockResolvedValue({ data: [{ embedding: [0] }] }) };
      });
      vi.stubGlobal('fetch', fetchSpy);
      try {
        await runDoctorJson();
        expect(relaxedAtCallTime).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
        for (const [k, v] of [['EMBED_BASE_URL', saved.base], ['EMBED_MODEL', saved.model], ['EMBED_SKIP_SSL_VERIFY', saved.skip]] as const) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
      }
    });

    /**
     * Covers spec `operator-tls-trust` / "Doctor reports on the settings actually in
     * effect". When EMBED_BASE_URL is set the real path is `fromEnv`, which never reads
     * the config — so a doctor that preferred config values described a setup nobody runs.
     */
    it('exercises the environment model, not the config model, when the endpoint came from the environment', async () => {
      const configManager = await import('../../core/services/config-manager.js');
      const saved = { base: process.env.EMBED_BASE_URL, model: process.env.EMBED_MODEL };
      process.env.EMBED_BASE_URL = 'https://embeddings.internal:8443/v1';
      process.env.EMBED_MODEL = 'env-model';
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        embedding: { model: 'config-model', apiKey: 'config-key' },
      } as never);
      const fetchSpy = vi.fn().mockResolvedValue({
        ok: true, json: vi.fn().mockResolvedValue({ data: [{ embedding: [0] }] }),
      });
      vi.stubGlobal('fetch', fetchSpy);

      try {
        await runDoctorJson();
        const body = JSON.parse((fetchSpy.mock.calls[0][1] as { body: string }).body);
        expect(body.model).toBe('env-model');
        expect(body.model).not.toBe('config-model');
        const headers = (fetchSpy.mock.calls[0][1] as { headers: Record<string, string> }).headers;
        expect(headers.Authorization).not.toContain('config-key');
      } finally {
        vi.unstubAllGlobals();
        for (const [k, v] of [['EMBED_BASE_URL', saved.base], ['EMBED_MODEL', saved.model]] as const) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
        vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
          projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        } as never);
      }
    });

    it.each([
      ['JSON', runDoctorJson],
      ['human-readable', runDoctorText],
    ])('redacts an exact echoed embedding credential from %s results', async (_format, runDoctor) => {
      const configManager = await import('../../core/services/config-manager.js');
      const savedKey = process.env.EMBED_API_KEY;
      const savedBase = process.env.EMBED_BASE_URL;
      const credential = 'local-embedding-value';
      process.env.EMBED_API_KEY = credential;
      process.env.EMBED_BASE_URL = 'https://localhost:11434/v1';
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        embedding: { model: 'local-embedding-model' },
      } as never);
      const fetchSpy = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: vi.fn().mockResolvedValue(`provider reflected ${credential}`),
      });
      vi.stubGlobal('fetch', fetchSpy);

      try {
        const output = JSON.stringify(await runDoctor());
        expect(output).not.toContain(credential);
        expect(output).toContain('[REDACTED:api-key]');
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://localhost:11434/v1/embeddings',
          expect.any(Object),
        );
      } finally {
        vi.unstubAllGlobals();
        if (savedKey === undefined) delete process.env.EMBED_API_KEY;
        else process.env.EMBED_API_KEY = savedKey;
        if (savedBase === undefined) delete process.env.EMBED_BASE_URL;
        else process.env.EMBED_BASE_URL = savedBase;
        vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
          projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
        } as never);
      }
    });
  });

  // --------------------------------------------------------------------------
  describe('config check', () => {
    it('accepts effective global defaults even when no project config file exists', async () => {
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockRejectedValue(new Error('ENOENT'));
      const checks = await runDoctorJson();
      const configCheck = checks.find(c => c.name === 'openlore config')!;
      expect(configCheck.status).toBe('ok');
      // Honest wording: the project file is absent, user-wide defaults are in effect.
      expect(configCheck.detail).toMatch(/^no \.openlore[\\/]config\.json; using user-wide defaults/);
    });

    it('should show ok when config exists and parses', async () => {
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockResolvedValue(undefined);
      const checks = await runDoctorJson();
      const configCheck = checks.find(c => c.name === 'openlore config')!;
      expect(configCheck.status).toBe('ok');
      expect(configCheck.detail).toContain('nodejs');
      expect(configCheck.detail).not.toContain('user-wide defaults');
    });

    it('should show warn when neither project nor user configuration is available', async () => {
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockRejectedValue(new Error('ENOENT'));

      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue(null);

      const checks = await runDoctorJson();
      const configCheck = checks.find(c => c.name === 'openlore config')!;
      expect(configCheck.status).toBe('warn');
      expect(configCheck.fix).toContain('openlore init');
      // Onboarding: an un-set-up repo is steered to the one-command path first.
      expect(configCheck.fix).toContain('openlore install');
    });

    it('should show fail when config file exists but cannot be parsed', async () => {
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockResolvedValue(undefined);

      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue(null);

      const checks = await runDoctorJson();
      const configCheck = checks.find(c => c.name === 'openlore config')!;
      expect(configCheck.status).toBe('fail');
      expect(configCheck.fix).toContain('openlore init');
    });
  });

  // --------------------------------------------------------------------------
  describe('config schema check (add-config-schema-validation)', () => {
    it('shows ok when there is no config file to validate', async () => {
      // Default readFile mock rejects (ENOENT) — nothing to validate.
      const checks = await runDoctorJson();
      const schemaCheck = checks.find(c => c.name === 'Config schema')!;
      expect(schemaCheck.status).toBe('ok');
    });

    it('shows ok for a config with only known, well-typed keys', async () => {
      const { readFile } = await import('node:fs/promises');
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projectType: 'nodejs',
          openspecPath: 'openspec',
          analysis: { maxFiles: 1, includePatterns: [], excludePatterns: [] },
          generation: { domains: 'auto' },
          createdAt: '2026-01-01T00:00:00Z',
          lastRun: null,
        }) as never
      );
      const checks = await runDoctorJson();
      const schemaCheck = checks.find(c => c.name === 'Config schema')!;
      expect(schemaCheck.status).toBe('ok');
      expect(schemaCheck.detail).toContain('required fields present');
    });

    it('reports missing required sections instead of blessing an empty config', async () => {
      const { readFile } = await import('node:fs/promises');
      vi.mocked(readFile).mockResolvedValue('{}' as never);

      const checks = await runDoctorJson();
      const schemaCheck = checks.find(c => c.name === 'Config schema')!;

      expect(schemaCheck.status).toBe('warn');
      expect(schemaCheck.detail).toContain('analysis');
      expect(schemaCheck.detail).toContain('openlore init');
      expect(schemaCheck.detail).not.toContain('all keys known and well-typed');
    });

    it('reports an in-memory compatibility default without recommending init', async () => {
      const { readFile } = await import('node:fs/promises');
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          version: '1.0.0', projectType: 'nodejs', openspecPath: 'openspec',
          analysis: { maxFiles: 1, includePatterns: [], excludePatterns: ['dist/**'] },
          generation: { model: 'custom-model' },
          createdAt: '2026-01-01T00:00:00Z', lastRun: null,
        }) as never
      );

      const checks = await runDoctorJson();
      const schemaCheck = checks.find(c => c.name === 'Config schema')!;

      expect(schemaCheck.status).toBe('warn');
      expect(schemaCheck.detail).toContain('generation.domains');
      expect(schemaCheck.detail).toContain('"auto"');
      expect(schemaCheck.detail).toContain('compatibility defaults');
      expect(schemaCheck.fix).not.toContain('openlore init');
    });

    it('reports nested type mismatches', async () => {
      const { readFile } = await import('node:fs/promises');
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          version: '1.0.0', projectType: 'nodejs', openspecPath: 'openspec',
          analysis: { maxFiles: 'lots', includePatterns: [], excludePatterns: [] },
          generation: { domains: 'auto' }, createdAt: '2026-01-01T00:00:00Z', lastRun: null,
        }) as never
      );

      const checks = await runDoctorJson();
      const schemaCheck = checks.find(c => c.name === 'Config schema')!;
      expect(schemaCheck.status).toBe('warn');
      expect(schemaCheck.detail).toContain('analysis.maxFiles');
    });

    it('warns and names an unknown (typo\'d) key with a suggestion', async () => {
      const { readFile } = await import('node:fs/promises');
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projectType: 'nodejs',
          openspecPath: 'openspec',
          analysis: { maxFiles: 1, includePatterns: [], excludePatterns: [] },
          generation: { domains: 'auto' },
          createdAt: '2026-01-01T00:00:00Z',
          lastRun: null,
          pancResponse: { mode: 'off' },
        }) as never
      );
      const checks = await runDoctorJson();
      const schemaCheck = checks.find(c => c.name === 'Config schema')!;
      expect(schemaCheck.status).toBe('warn');
      expect(schemaCheck.detail).toContain('pancResponse');
      expect(schemaCheck.detail).toContain('panicResponse');
      expect(schemaCheck.fix).toContain('openlore init');
    });
  });

  // --------------------------------------------------------------------------
  describe('analysis artifacts check', () => {
    it('should show ok for fresh analysis (< warning threshold)', async () => {
      const { stat } = await import('node:fs/promises');
      vi.mocked(stat).mockResolvedValue({
        mtime: new Date(),
        isDirectory: () => true,
      } as ReturnType<typeof stat> extends Promise<infer T> ? T : never);

      const checks = await runDoctorJson();
      const artifactCheck = checks.find(c => c.name === 'Analysis artifacts')!;
      expect(artifactCheck.status).toBe('ok');
    });

    it('should show warn for stale analysis', async () => {
      const { stat } = await import('node:fs/promises');
      const staleDate = new Date(Date.now() - 30 * 24 * 3600 * 1000); // 30 days ago
      vi.mocked(stat).mockResolvedValue({ mtime: staleDate } as ReturnType<typeof stat> extends Promise<infer T> ? T : never);

      const checks = await runDoctorJson();
      const artifactCheck = checks.find(c => c.name === 'Analysis artifacts')!;
      expect(artifactCheck.status).toBe('warn');
      expect(artifactCheck.fix).toContain('openlore analyze');
    });

    it('should show warn when no analysis exists', async () => {
      const { stat } = await import('node:fs/promises');
      vi.mocked(stat).mockRejectedValue(new Error('ENOENT'));

      const checks = await runDoctorJson();
      const artifactCheck = checks.find(c => c.name === 'Analysis artifacts')!;
      expect(artifactCheck.status).toBe('warn');
      // Onboarding: steer to the one-command setup before the manual analyze.
      expect(artifactCheck.fix).toContain('openlore install');
    });
  });

  // --------------------------------------------------------------------------
  describe('Parse health check (memory-degradation disclosure)', () => {
    async function withParseHealth(report: unknown): Promise<Awaited<ReturnType<typeof checkParseHealth>>> {
      const { readFile } = await import('node:fs/promises');
      vi.mocked(readFile).mockImplementation(async (p: any) =>
        String(p).endsWith('parse-health.json')
          ? JSON.stringify(report)
          : Promise.reject(new Error('ENOENT')),
      );
      return checkParseHealth('/repo');
    }

    it('warns and names the reduction when only a memoryDegradation is present', async () => {
      const result = await withParseHealth({
        totalDegradedFiles: 0,
        files: [],
        byLanguage: [],
        memoryDegradation: {
          tier: 'shed-overlay',
          shed: ['cfg-overlay'],
          estimatedBytes: 3_100_000_000,
          availableHeapBytes: 2_000_000_000,
        },
      });
      expect(result.status).toBe('warn');
      expect(result.detail).toContain('Reduced under memory pressure');
      expect(result.detail).toContain('CFG/def-use overlay');
      expect(result.fix).toContain('OPENLORE_HEAP_MB');
      expect(result.fix).toContain('OPENLORE_FORCE_MEMORY_TIER=full');
    });

    it('stays ok for a clean report (no degradation, no exclusions)', async () => {
      const result = await withParseHealth({ totalDegradedFiles: 0, files: [], byLanguage: [] });
      expect(result.status).toBe('ok');
      expect(result.detail).toBe('no files parsed with errors');
    });

    it('warns when script containers retain unanalyzed framework semantics', async () => {
      const result = await withParseHealth({
        totalDegradedFiles: 0, files: [], byLanguage: [],
        scriptContainers: [{
          format: 'Vue', extension: '.vue', fileCount: 2, scriptBlockCount: 3,
          extractedScriptBlockCount: 3,
          limitations: ['template expressions', 'framework macros', 'Svelte reactive statements'],
          files: [],
        }],
      });
      expect(result.status).toBe('warn');
      expect(result.detail).toContain('script-container boundary');
      expect(result.detail).toContain('2 .vue files');
      expect(result.detail).toContain('template expressions');
    });

    it('warns mentioning both per-file errors and the memory reduction when both apply', async () => {
      const result = await withParseHealth({
        totalDegradedFiles: 2,
        files: [],
        byLanguage: [{ language: 'typescript', degradedFiles: 2 }],
        memoryDegradation: {
          tier: 'shed-overlay-and-deep-analysis',
          shed: ['cfg-overlay', 'deep-analysis-breadth'],
          estimatedBytes: 5_000_000_000,
          availableHeapBytes: 2_000_000_000,
        },
      });
      expect(result.status).toBe('warn');
      expect(result.detail).toContain('parsed with errors');
      expect(result.detail).toContain('Reduced under memory pressure');
      // Both remedies are offered: the grammar-bump path and the larger-heap path.
      expect(result.fix).toContain('tree-sitter-*');
      expect(result.fix).toContain('OPENLORE_HEAP_MB');
    });
  });

  // --------------------------------------------------------------------------
  describe('exit code', () => {
    it('should report a fail when a deterministic check fails (unparseable config)', async () => {
      consoleSpy.mockImplementation(() => {});
      // A missing LLM is only a warning now (B4); a genuine fail comes from a
      // deterministic check — here an existing-but-unparseable config.
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockResolvedValue(undefined);
      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue(null);

      const checks = await runDoctorJson();
      const configCheck = checks.find(c => c.name === 'openlore config')!;
      expect(configCheck.status).toBe('fail');
      const failures = checks.filter(c => c.status === 'fail');
      expect(failures.length).toBeGreaterThan(0);
    });

    it('missing LLM/embedding alone does NOT fail (exit stays 0)', async () => {
      consoleSpy.mockImplementation(() => {});
      // Valid, parseable config so the deterministic checks all pass/warn.
      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
      } as never);
      const keyVars = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_COMPAT_API_KEY'];
      const saved: Record<string, string | undefined> = {};
      for (const k of keyVars) { saved[k] = process.env[k]; delete process.env[k]; }
      process.env.OPENAI_API_KEY = 'sk-test-openai'; // a provider is asked for, and fails

      const llmService = await import('../../core/services/llm-service.js');
      vi.mocked(llmService.createLLMService).mockImplementationOnce(() => {
        throw new Error('No API key');
      });
      try {
        const checks = await runDoctorJson();
        const llmCheck = checks.find(c => c.name === 'LLM connection')!;
        expect(llmCheck.status).toBe('warn');
        expect(checks.filter(c => c.status === 'fail')).toHaveLength(0);
      } finally {
        for (const k of keyVars) { if (saved[k] !== undefined) process.env[k] = saved[k]; else delete process.env[k]; }
      }
    });

    it('should not set exitCode=1 when all checks pass', async () => {
      consoleSpy.mockImplementation(() => {});
      const saved: Record<string, string | undefined> = {};
      saved['ANTHROPIC_API_KEY'] = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';
      mockExecSuccess();

      try {
        await doctorCommand.parseAsync([], { from: 'user' });
        expect(process.exitCode).not.toBe(1);
      } finally {
        if (saved['ANTHROPIC_API_KEY'] === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = saved['ANTHROPIC_API_KEY'];
      }
    });

    it('non-JSON: logger.success is called when all checks pass', async () => {
      // Commander.js v12 does not reset option values between parseAsync calls,
      // so we must manually reset --json to false before running in non-JSON mode.
      doctorCommand.setOptionValue('json', false);

      // Re-mock fs functions (clearAllMocks may reset mockResolvedValue)
      const { stat, access } = await import('node:fs/promises');
      vi.mocked(stat).mockResolvedValue({ mtime: new Date() } as ReturnType<typeof stat> extends Promise<infer T> ? T : never);
      vi.mocked(access).mockResolvedValue(undefined);
      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
      } as never);

      // Ensure createLLMService returns a working mock (clearAllMocks resets it)
      const llmService = await import('../../core/services/llm-service.js');
      vi.mocked(llmService.createLLMService).mockReturnValue({
        complete: vi.fn().mockResolvedValue({ model: 'claude-opus-4-6', content: 'pong' }),
        saveLogs: vi.fn().mockResolvedValue(undefined),
      } as never);

      const saved = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-key';

      const loggerModule = await import('../../utils/logger.js');
      vi.mocked(loggerModule.logger.success).mockClear();
      const { VectorIndex } = await import('../../core/analyzer/vector-index.js');
      const indexExists = vi.spyOn(VectorIndex, 'exists').mockReturnValue(true);
      // The graph-store check opens the checkout's REAL `.openlore/analysis/call-graph.db`; a
      // developer's stale local index (from an older OpenLore) turned this test red off CI.
      const { EdgeStore } = await import('../../core/services/edge-store.js');
      const storeExists = vi.spyOn(EdgeStore, 'exists').mockReturnValue(false);

      try {
        await doctorCommand.parseAsync([], { from: 'user' });
        expect(vi.mocked(loggerModule.logger.success)).toHaveBeenCalledWith('All checks passed!');
      } finally {
        indexExists.mockRestore();
        storeExists.mockRestore();
        if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = saved;
      }
    });

    it('non-JSON: logger.error called and exitCode=1 when a deterministic check fails', async () => {
      doctorCommand.setOptionValue('json', false);

      // Trigger a genuine fail via an existing-but-unparseable config (missing
      // LLM would only warn now, B4).
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockResolvedValue(undefined);
      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue(null);

      const loggerModule = await import('../../utils/logger.js');
      vi.mocked(loggerModule.logger.error).mockClear();

      await doctorCommand.parseAsync([], { from: 'user' });
      expect(vi.mocked(loggerModule.logger.error)).toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('JSON: exitCode=1 when a deterministic check fails, and stdout is the report', async () => {
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockResolvedValue(undefined);
      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue(null);

      const checks = await runDoctorJson();
      expect(checks.some(c => c.status === 'fail')).toBe(true);
      expect(process.exitCode).toBe(1);
    });

    it('JSON: --fix is refused on stderr, nothing is applied, and stdout is still the report', async () => {
      const loggerModule = await import('../../utils/logger.js');
      const checks = await runDoctorJson(['--fix']);
      expect(Array.isArray(checks)).toBe(true);
      expect(vi.mocked(loggerModule.logger.error)).toHaveBeenCalledWith(expect.stringContaining('--fix'));
      expect(vi.mocked(loggerModule.logger.section)).not.toHaveBeenCalledWith('openlore doctor --fix');
      expect(process.exitCode).toBe(1);
    });

    it('non-JSON summary names the warned check, not a hardcoded "optional features" line (fix-cli-output-hygiene)', async () => {
      doctorCommand.setOptionValue('json', false);

      // Valid config so nothing FAILS; a provider key that cannot be used makes the LLM check WARN.
      const configManager = await import('../../core/services/config-manager.js');
      vi.mocked(configManager.readOpenLoreConfig).mockResolvedValue({
        projectType: 'nodejs', createdAt: '2024-01-01T00:00:00Z', openspecPath: './openspec', maxFiles: 500,
      } as never);
      const keyVars = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_COMPAT_API_KEY'];
      const saved: Record<string, string | undefined> = {};
      for (const k of keyVars) { saved[k] = process.env[k]; delete process.env[k]; }
      process.env.OPENAI_API_KEY = 'sk-test-openai'; // a provider is asked for, and fails: a warning

      const llmService = await import('../../core/services/llm-service.js');
      vi.mocked(llmService.createLLMService).mockImplementationOnce(() => { throw new Error('No API key'); });

      const loggerModule = await import('../../utils/logger.js');
      vi.mocked(loggerModule.logger.warning).mockClear();

      try {
        await doctorCommand.parseAsync([], { from: 'user' });
        const warnCalls = vi.mocked(loggerModule.logger.warning).mock.calls.map(c => String(c[0]));
        const summary = warnCalls.find(m => /\d+ warning\(s\):/.test(m));
        expect(summary, `expected a summary warning; got: ${JSON.stringify(warnCalls)}`).toBeTruthy();
        // Derived from the actual warned checks, not the old hardcoded assumption.
        expect(summary).toContain('LLM connection');
        expect(summary).not.toContain('optional features (LLM generate, embeddings) may be limited');
      } finally {
        for (const k of keyVars) { if (saved[k] !== undefined) process.env[k] = saved[k]; else delete process.env[k]; }
      }
    });
  });

  // --------------------------------------------------------------------------
  describe('disk space check', () => {
    it('should show fail when available disk is critically low', async () => {
      // df -k output: header + data line with low available (col 3 = 100 KB = ~0 MB)
      mockExecSuccess('Filesystem 1K-blocks Used Available Use% Mounted\n/dev/disk1 100000000 99999900 100 0% /');

      const checks = await runDoctorJson();
      const diskCheck = checks.find(c => c.name === 'Disk space')!;
      expect(diskCheck.status).toBe('fail');
      expect(diskCheck.detail).toContain('MB available');
    });

    it('should show warn when available disk is low', async () => {
      // ~400 MB available (between FAIL and WARN thresholds)
      mockExecSuccess('Filesystem 1K-blocks Used Available Use% Mounted\n/dev/disk1 100000000 99590000 410000 0% /');

      const checks = await runDoctorJson();
      const diskCheck = checks.find(c => c.name === 'Disk space')!;
      expect(diskCheck.status).toBe('warn');
      expect(diskCheck.detail).toContain('MB available');
    });

    it('should show ok when disk has plenty of space', async () => {
      // 50 GB available
      mockExecSuccess('Filesystem 1K-blocks Used Available Use% Mounted\n/dev/disk1 200000000 100000000 52428800 0% /');

      const checks = await runDoctorJson();
      const diskCheck = checks.find(c => c.name === 'Disk space')!;
      expect(diskCheck.status).toBe('ok');
      expect(diskCheck.detail).toContain('MB available');
    });
  });

  // --------------------------------------------------------------------------
  describe('MCP wiring check', () => {
    /**
     * Make readFile return given JSON for matching relative paths, ENOENT otherwise.
     *
     * Separators normalised before matching: the code under test builds its paths with
     * `join`, so on Windows it asks for `…\.claude\settings.json` and a POSIX-spelled
     * suffix here would match nothing — the fixture would silently claim the file is
     * absent instead of exercising the check.
     */
    async function mockMcpFiles(files: Record<string, unknown>): Promise<void> {
      const { readFile } = await import('node:fs/promises');
      vi.mocked(readFile).mockImplementation(((p: any) => {
        const path = String(p).split('\\').join('/');
        for (const [rel, content] of Object.entries(files)) {
          if (path.endsWith(rel)) return Promise.resolve(JSON.stringify(content));
        }
        return Promise.reject(new Error('ENOENT'));
      }) as never);
    }

    const OPENLORE_SERVER = { mcpServers: { openlore: { command: 'npx', args: ['--yes', 'openlore', 'mcp'] } } };

    it('is omitted when no MCP wiring is present', async () => {
      const checks = await runDoctorJson();
      expect(checks.find(c => c.name === 'MCP wiring')).toBeUndefined();
    });

    it('warns when the server lives only in .claude/settings.json', async () => {
      await mockMcpFiles({ '.claude/settings.json': OPENLORE_SERVER });
      const checks = await runDoctorJson();
      const mcp = checks.find(c => c.name === 'MCP wiring')!;
      expect(mcp.status).toBe('warn');
      expect(mcp.detail).toContain('settings.json');
      expect(mcp.fix).toContain('--force');
    });

    it('passes when the server lives in .mcp.json', async () => {
      await mockMcpFiles({ '.mcp.json': OPENLORE_SERVER });
      const checks = await runDoctorJson();
      const mcp = checks.find(c => c.name === 'MCP wiring')!;
      expect(mcp.status).toBe('ok');
    });

    // The wired entry names an absolute launcher since fix-windows-console-flash-from-npx-shim.
    // That buys a console window fewer per agent turn on Windows, and costs a path that a
    // moved install can invalidate — where the only other symptom is a silent hook failure.
    const DIRECT_SERVER = {
      mcpServers: {
        openlore: {
          command: '/usr/local/bin/node',
          args: ['/usr/local/lib/node_modules/openlore/dist/cli/index.js', 'mcp', '--preset', 'substrate'],
        },
      },
    };

    it('warns when the wired launcher path no longer exists', async () => {
      await mockMcpFiles({ '.mcp.json': DIRECT_SERVER });
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockRejectedValue(new Error('ENOENT'));

      const checks = await runDoctorJson();
      const mcp = checks.find(c => c.name === 'MCP wiring')!;
      expect(mcp.status).toBe('warn');
      expect(mcp.detail).toContain('dist/cli/index.js');
      expect(mcp.fix).toContain('--force');
    });

    it('passes when the wired launcher is still on disk', async () => {
      await mockMcpFiles({ '.mcp.json': DIRECT_SERVER });
      const { access } = await import('node:fs/promises');
      vi.mocked(access).mockResolvedValue(undefined);

      const checks = await runDoctorJson();
      expect(checks.find(c => c.name === 'MCP wiring')!.status).toBe('ok');
    });

    it('warns about a stale settings.json entry when both files have it', async () => {
      await mockMcpFiles({ '.claude/settings.json': OPENLORE_SERVER, '.mcp.json': OPENLORE_SERVER });
      const checks = await runDoctorJson();
      const mcp = checks.find(c => c.name === 'MCP wiring')!;
      expect(mcp.status).toBe('warn');
      expect(mcp.detail).toContain('stale');
    });
  });
});
