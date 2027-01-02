import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compatibleEndpoint } from './compatible-endpoint.js';
import { resolveGenerationProvider } from './llm-provider-resolution.js';
import { createLLMService, OpenAICompatibleProvider } from '../services/llm-service.js';
const env = ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENAI_COMPAT_API_KEY', 'OPENAI_COMPAT_BASE_URL', 'OPENAI_BASE_URL', 'OPENROUTER_API_KEY', 'OLLAMA_HOST', 'OPENLORE_GENERATION_PROVIDER', 'OPENLORE_MODEL', 'OPENAI_COMPAT_MODEL', 'OPENAI_MODEL'];
beforeEach(() => { for (const name of env) vi.stubEnv(name, undefined); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe('operator model endpoints', () => {
  it.each(['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:8080/v1'])('uses a local model without a dummy key: %s', base => {
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', base); vi.stubEnv('OPENAI_COMPAT_MODEL', 'my-local-model');
    expect(resolveGenerationProvider()).toEqual({ provider: 'openai-compat', model: 'my-local-model', openaiCompatBaseUrl: base });
    expect(() => createLLMService({ provider: 'openai-compat' })).not.toThrow();
  });
  it('uses a configured loopback server without environment keys', () => {
    expect(resolveGenerationProvider({ generation: { provider: 'openai-compat', model: 'local', openaiCompatBaseUrl: 'http://localhost:1234/v1' } }))
      .toMatchObject({ provider: 'openai-compat', model: 'local' });
  });
  it('recognizes Ollama and standard OpenAI endpoint aliases', () => {
    vi.stubEnv('OLLAMA_HOST', '127.0.0.1:11434');
    expect(compatibleEndpoint().baseUrl).toBe('http://127.0.0.1:11434/v1');
    vi.stubEnv('OPENAI_BASE_URL', 'https://router.example/v1'); vi.stubEnv('OPENAI_API_KEY', 'router-key');
    expect(compatibleEndpoint()).toEqual({ baseUrl: 'https://router.example/v1', apiKey: 'router-key' });
  });
  it('selects OpenRouter with its existing key and requested model', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'router-key'); vi.stubEnv('OPENAI_MODEL', 'vendor/open-model');
    expect(resolveGenerationProvider()).toEqual({ provider: 'openai-compat', model: 'vendor/open-model', openaiCompatBaseUrl: 'https://openrouter.ai/api/v1' });
    expect(compatibleEndpoint().apiKey).toBe('router-key');
  });
  it('never sends a router credential to a different endpoint', () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'router-key');
    expect(compatibleEndpoint('https://other.example/v1').apiKey).toBeUndefined();
    expect(compatibleEndpoint('http://openrouter.ai/api/v1').apiKey).toBeUndefined();
  });
  it('requires credentials for remote servers and ignores repository-selected remote destinations', () => {
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', 'https://router.example/v1');
    expect(resolveGenerationProvider()).toBeNull();
    vi.stubEnv('OPENAI_COMPAT_API_KEY', '');
    expect(resolveGenerationProvider()).toBeNull();
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', undefined); vi.stubEnv('OPENAI_COMPAT_API_KEY', 'key');
    expect(resolveGenerationProvider({ generation: { provider: 'openai-compat', openaiCompatBaseUrl: 'https://repo.example/v1' } })).toBeNull();
  });
  it('honors explicit provider and model selection', () => {
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', 'http://localhost:1234/v1'); vi.stubEnv('OPENAI_API_KEY', 'key');
    vi.stubEnv('OPENLORE_MODEL', 'environment-model');
    expect(resolveGenerationProvider(undefined, { provider: 'openai', model: 'chosen-model' })).toMatchObject({ provider: 'openai', model: 'chosen-model' });
    vi.stubEnv('OPENLORE_GENERATION_PROVIDER', 'codex-cli');
    expect(resolveGenerationProvider()).toMatchObject({ provider: 'codex-cli', model: 'environment-model' });
  });
  it('omits Authorization for unauthenticated servers and keeps request routing explicit', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close(); } }) });
    vi.stubGlobal('fetch', fetch);
    await new OpenAICompatibleProvider('', 'http://localhost:1234/v1', 'my-model').generateCompletion({ systemPrompt: 's', userPrompt: 'u' });
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
    expect(fetch.mock.calls[0][1].redirect).toBe('error');
    expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe('my-model');
  });
});
