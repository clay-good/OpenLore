import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeGeneration, resolveGenerationProvider } from './generation-core.js';
import { writeFile } from 'node:fs/promises';
import { resolveSpecLinkIndex } from '../generator/spec-link-service.js';
import { SpecSnapshotGenerator } from '../analyzer/spec-snapshot-generator.js';
import { join, resolve } from 'node:path';

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../generator/spec-link-service.js', () => ({
  resolveSpecLinkIndex: vi.fn().mockResolvedValue({
    state: 'available',
    index: { stats: { linked: 1, totalRequirements: 1 } },
  }),
}));
vi.mock('../generator/rag-manifest-generator.js', () => ({
  RagManifestGenerator: vi.fn().mockImplementation(function(this: unknown) {
    Object.assign(this as object, { generate: vi.fn().mockReturnValue({ domains: ['api'] }) });
  }),
}));
vi.mock('../analyzer/spec-snapshot-generator.js', () => ({
  SpecSnapshotGenerator: vi.fn().mockImplementation(function(this: unknown) {
    Object.assign(this as object, { generate: vi.fn().mockResolvedValue({}) });
  }),
}));

describe('resolveGenerationProvider', () => {
  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_COMPAT_API_KEY;
    delete process.env.OPENAI_COMPAT_BASE_URL;
    delete process.env.GEMINI_API_KEY;
  });

  it('honors an explicit keyless provider and model without API keys', () => {
    expect(resolveGenerationProvider({ generation: {} }, {
      provider: 'codex-cli',
      model: 'gpt-5-codex',
    })).toEqual({
      provider: 'codex-cli',
      model: 'gpt-5-codex',
      openaiCompatBaseUrl: undefined,
    });
  });

  it('uses a keyless configured provider, with or without the operator signal', () => {
    // `generation.provider` is committed in the analyzed repository and a keyless CLI
    // provider has no credential brake, so OpenLore discloses that the REPOSITORY chose to
    // launch a locally-authenticated agent binary — it does not refuse, because selecting a
    // provider in config is the documented way to configure generation. The operator signal
    // only silences the line. See llm-provider-resolution.test.ts for the disclosure itself.
    const config = { generation: { provider: 'claude-code', model: 'sonnet' } };
    const expected = { provider: 'claude-code', model: 'sonnet', openaiCompatBaseUrl: undefined };
    expect(resolveGenerationProvider(config)).toEqual(expected);

    process.env.OPENLORE_GENERATION_PROVIDER = 'claude-code';
    try {
      expect(resolveGenerationProvider(config)).toEqual(expected);
    } finally {
      delete process.env.OPENLORE_GENERATION_PROVIDER;
    }
  });

  it('uses the same environment priority as the CLI', () => {
    process.env.OPENAI_API_KEY = 'openai';
    process.env.GEMINI_API_KEY = 'gemini';
    process.env.ANTHROPIC_API_KEY = 'anthropic';

    expect(resolveGenerationProvider({ generation: {} })?.provider).toBe('anthropic');
  });

  it('returns null when neither a key nor a keyless provider is configured', () => {
    expect(resolveGenerationProvider({ generation: {} })).toBeNull();
  });

  it.each([
    ['anthropic', 'ANTHROPIC_API_KEY'],
    ['openai', 'OPENAI_API_KEY'],
    ['openai-compat', 'OPENAI_COMPAT_API_KEY'],
    ['gemini', 'GEMINI_API_KEY'],
  ] as const)('requires keyed provider %s to have its own credential', (provider, envName) => {
    process.env.ANTHROPIC_API_KEY = 'wrong-provider-key';
    if (envName === 'ANTHROPIC_API_KEY') {
      delete process.env.ANTHROPIC_API_KEY;
      process.env.OPENAI_API_KEY = 'wrong-provider-key';
    }

    expect(resolveGenerationProvider({ generation: { provider } })).toBeNull();

    process.env[envName] = 'selected-provider-key';
    if (provider === 'openai-compat') process.env.OPENAI_COMPAT_BASE_URL = 'https://router.example/v1';
    expect(resolveGenerationProvider({ generation: { provider } })?.provider).toBe(provider);
  });

  it('uses the override provider default when its provider differs from configured model', () => {
    process.env.GEMINI_API_KEY = 'gemini';
    const resolved = resolveGenerationProvider(
      { generation: { provider: 'anthropic', model: 'claude-custom' } },
      { provider: 'gemini' },
    );
    expect(resolved?.model).toMatch(/gemini/i);
    expect(resolved?.model).not.toBe('claude-custom');
  });

  it('keeps a configured model when the override selects the same provider', () => {
    process.env.ANTHROPIC_API_KEY = 'anthropic';
    expect(resolveGenerationProvider(
      { generation: { provider: 'anthropic', model: 'claude-custom' } },
      { provider: 'anthropic' },
    )?.model).toBe('claude-custom');
  });
});

// Resolve the root literal for the HOST platform and compose children with `join`:
// a bare "/repo" is not a fully-qualified Windows path, so the product's `safeJoin`
// confinement rejects every child of it and the manifest write never happens.
const ROOT = resolve('/repo');
const OPENSPEC_ROOT = join(ROOT, 'openspec');

describe('finalizeGeneration', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shares mapping, RAG manifest, and snapshot finalization', async () => {
    await finalizeGeneration({
      rootPath: ROOT,
      openspecRoot: OPENSPEC_ROOT,
      openspecPath: 'openspec',
      metadataSpecs: [] as never[],
    });

    expect(resolveSpecLinkIndex).toHaveBeenCalledWith(expect.objectContaining({
      rootPath: ROOT, openspecPath: 'openspec', persist: true,
    }));
    expect(writeFile).toHaveBeenCalledWith(
      join(OPENSPEC_ROOT, 'rag-manifest.json'),
      expect.any(String),
      expect.anything(),
    );
    expect(SpecSnapshotGenerator).toHaveBeenCalledWith(ROOT, 'openspec');
  });

  it('does not replace the global RAG manifest for scoped generation', async () => {
    await finalizeGeneration({
      rootPath: ROOT,
      openspecRoot: OPENSPEC_ROOT,
      openspecPath: 'openspec',
      metadataSpecs: [] as never[],
      scoped: true,
    });

    expect(writeFile).not.toHaveBeenCalled();
  });
});
