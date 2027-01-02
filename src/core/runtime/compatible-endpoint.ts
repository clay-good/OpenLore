/** Operator-owned endpoint aliases shared by provider resolution and construction. */
import { isLoopbackHost } from '../../utils/loopback.js';

export function compatibleEndpoint(baseUrl?: string): { baseUrl?: string; apiKey?: string } {
  const ollama = process.env.OLLAMA_HOST?.replace(/\/$/, '');
  const base = baseUrl || process.env.OPENAI_COMPAT_BASE_URL || process.env.OPENAI_BASE_URL
    || (ollama ? `${/^https?:\/\//.test(ollama) ? ollama : `http://${ollama}`}/v1` : undefined)
    || (process.env.OPENROUTER_API_KEY ? 'https://openrouter.ai/api/v1' : undefined);
  let local = false;
  let openrouter = false;
  if (base) {
    try {
      const url = new URL(base);
      local = ['http:', 'https:'].includes(url.protocol) && isLoopbackHost(url.hostname);
      openrouter = url.protocol === 'https:' && url.host === 'openrouter.ai';
    } catch { /* the provider reports an invalid endpoint when called */ }
  }
  return {
    baseUrl: base,
    apiKey: process.env.OPENAI_COMPAT_API_KEY
      || (openrouter ? process.env.OPENROUTER_API_KEY : undefined)
      || (process.env.OPENAI_BASE_URL ? process.env.OPENAI_API_KEY : undefined)
      || (local ? '' : undefined),
  };
}
