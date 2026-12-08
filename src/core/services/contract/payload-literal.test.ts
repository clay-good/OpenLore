import { describe, it, expect } from 'vitest';
import { readCallBody, PLATFORM_FETCH_RECEIVERS } from './payload-literal.js';
import { PLATFORM_FETCH_RECEIVERS as EXTRACTOR_RECEIVERS } from '../../analyzer/http-route-parser.js';

const at = (text: string, client = 'fetch') => readCallBody(text, text.indexOf(client === 'fetch' ? 'fetch' : 'axios'), client);

describe('literal request bodies at a call site', () => {
  it('reads JSON.stringify and object bodies, with shorthand, quoted, and nested values', () => {
    expect(at("fetch('/v1/orders', { method: 'POST', body: JSON.stringify({ items, 'note': `a ${x}`, total: f({ y: 1 }) }) });")).toEqual({ kind: 'literal', keys: ['items', 'note', 'total'] });
    expect(at("axios.post('/v1/orders', { customerId: id, items: [1, 2] })", 'axios')).toEqual({ kind: 'literal', keys: ['customerId', 'items'] });
    expect(at("axios.put('/v1/orders', JSON.stringify({ a: '}' }))", 'axios')).toEqual({ kind: 'literal', keys: ['a'] });
  });

  it('a spread, a computed key, or a variable is not literal; no body is absent', () => {
    expect(at("fetch('/v1/orders', { method: 'POST', body: JSON.stringify({ ...base, items }) })").kind).toBe('not-literal');
    expect(at("fetch('/v1/orders', { method: 'POST', body: JSON.stringify({ [k]: 1 }) })").kind).toBe('not-literal');
    expect(at("fetch('/v1/orders', { method: 'POST', body: payload })").kind).toBe('not-literal');
    expect(at("fetch('/v1/orders', { method: 'POST', body })").kind).toBe('not-literal');
    expect(at("fetch('/v1/orders', opts)").kind).toBe('not-literal');
    expect(at("fetch('/v1/orders', { method: 'POST' })")).toEqual({ kind: 'absent' });
    expect(at("axios.post('/v1/orders')", 'axios')).toEqual({ kind: 'absent' });
    expect(at("axios.get('/v1/orders', { params })", 'axios').kind).toBe('not-literal');
  });

  it('never reads keys past a comment or a regular expression, a fetch wrapper, or another body key', () => {
    expect(at("fetch('/orders', {\n method: 'POST',\n body: JSON.stringify({ host: /https?:\\/\\//.test(u), customerId,\n items }) })").kind).toBe('not-literal');
    expect(at("fetch('/orders', { method: 'POST', body: JSON.stringify({ a /* , b */ }) })").kind).toBe('not-literal');
    const wrapped = "api.fetch('/orders', { method: 'POST', json: payload })";
    expect(readCallBody(wrapped, wrapped.indexOf('fetch'), 'fetch').kind).toBe('not-literal');
    const global = "window.fetch('/orders', { method: 'POST' })";
    expect(readCallBody(global, global.indexOf('fetch'), 'fetch')).toEqual({ kind: 'absent' });
    expect(at("fetch('/orders', { method: 'POST', data: x })").kind).toBe('not-literal');
  });

  it('agrees with the extractor about which receivers are the platform fetch', () => {
    // The extractor reads `global.fetch(u, init)` as the platform `fetch` and states its method.
    // While `global` was missing from the list here, this reader called the very same argument a
    // wrapper's — two layers disagreeing about one argument, and the stated reason was false.
    const g = "await global.fetch('/orders', { method: 'POST', body: JSON.stringify({ sku }) })";
    expect(readCallBody(g, g.indexOf('fetch'), 'fetch')).toEqual({ kind: 'literal', keys: ['sku'] });
  });

  it('does not assess the body of an ofetch-style $fetch', () => {
    // ofetch takes the body under `body` too, but nothing here proves the callee is ofetch
    // rather than a file-local `const $fetch = …`, so no verdict is stated.
    const f = "await $fetch('/orders', { method: 'POST', body: { sku: 'x' } })";
    const read = readCallBody(f, f.indexOf('$fetch'), 'fetch');
    expect(read.kind).toBe('not-literal');
    expect(read).toMatchObject({ reason: expect.stringContaining('ofetch') });
  });

  it('resolves the receiver across whitespace, a broken chain and optional chaining', () => {
    // A fixed-width look-behind read 12 raw characters: `api . fetch(` lost the dot and was read
    // as the platform fetch, while `globalThis\n  .fetch(` and `globalThis?.fetch(` lost the
    // receiver and were called wrappers — each one a verdict the extractor contradicts.
    const spaced = "return api . fetch('/orders', { body: JSON.stringify({ sku }) })";
    expect(readCallBody(spaced, spaced.indexOf('fetch'), 'fetch'))
      .toEqual({ kind: 'not-literal', reason: 'the call is a fetch wrapper' });
    const broken = "return globalThis\n  .fetch('/orders', { method: 'POST', body: JSON.stringify({ sku }) })";
    expect(readCallBody(broken, broken.indexOf('fetch'), 'fetch')).toEqual({ kind: 'literal', keys: ['sku'] });
    const optional = "return globalThis?.fetch('/orders', { method: 'POST', body: JSON.stringify({ sku }) })";
    expect(readCallBody(optional, optional.indexOf('fetch'), 'fetch')).toEqual({ kind: 'literal', keys: ['sku'] });
  });

  it('does not read a comment as the token before the call', () => {
    // A receiver separated from its call by a comment is ordinary formatting; reading the
    // comment's last character as the preceding token made `api.fetch` read as the bare
    // platform fetch, and a wrapper's own options object was then checked as `RequestInit`.
    const blocked = "return api /* why */ . /* here */ fetch('/orders', { body: JSON.stringify({ sku }) })";
    expect(readCallBody(blocked, blocked.indexOf('fetch('), 'fetch'))
      .toEqual({ kind: 'not-literal', reason: 'the call is a fetch wrapper' });
    // A line comment's text cannot be told from code by scanning backwards, so the receiver is
    // reported unreadable rather than guessed at.
    const lined = "return api.\n// not the receiver\nfetch('/orders', { body: JSON.stringify({ sku }) })";
    expect(readCallBody(lined, lined.indexOf('fetch('), 'fetch').kind).toBe('not-literal');
    // A comment BEFORE a real platform call still leaves it readable.
    const ok = "/* send it */ fetch('/orders', { method: 'POST', body: JSON.stringify({ sku }) })";
    expect(readCallBody(ok, ok.indexOf('fetch'), 'fetch')).toEqual({ kind: 'literal', keys: ['sku'] });
  });

  it('keeps the same platform receivers as the extractor', () => {
    // Two lists, one truth. The extractor states a method by reading the second argument as
    // `RequestInit`; while `global` was in one list and not the other, this reader called the
    // very same argument a wrapper's and showed the agent a false reason. They are not one
    // import because Pass-1's import closure keys the fact cache, so this test is the link.
    expect([...PLATFORM_FETCH_RECEIVERS].sort()).toEqual([...EXTRACTOR_RECEIVERS].sort());
  });

  it('deep template nesting stays bounded', () => {
    const deep = "fetch('/o', { method: 'POST', body: `" + '${`'.repeat(5000) + '`}'.repeat(5000) + "` })";
    expect(() => at(deep)).not.toThrow();
  });
});
