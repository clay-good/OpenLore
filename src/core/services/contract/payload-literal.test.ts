import { describe, it, expect } from 'vitest';
import { readCallBody } from './payload-literal.js';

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

  it('reads the body of a platform fetch whatever precedes the call', () => {
    // Whether a call is the platform `fetch` is the EXTRACTOR's fact, read from the syntax tree;
    // this reader states no receiver of its own. A text scan here contradicted it — a comment
    // above a real `fetch`, or a `//` inside a string earlier on the line, read as a wrapper and
    // killed a true finding, with a reason about a wrapper the file does not hold.
    const commented = "// send the order\nawait fetch('/orders', { method: 'POST', body: JSON.stringify({ sku }) })";
    expect(readCallBody(commented, commented.indexOf('fetch('), 'fetch')).toEqual({ kind: 'literal', keys: ['sku'] });
    const slashes = "const B = 'https://api.example.com'; await fetch('/orders', { method: 'POST', body: JSON.stringify({ sku }) })";
    expect(readCallBody(slashes, slashes.indexOf('fetch('), 'fetch')).toEqual({ kind: 'literal', keys: ['sku'] });
    const chained = "await globalThis\n  .fetch('/orders', { method: 'POST', body: JSON.stringify({ sku }) })";
    expect(readCallBody(chained, chained.indexOf('fetch('), 'fetch')).toEqual({ kind: 'literal', keys: ['sku'] });
  });

  it('does not assess the body of an ofetch-style $fetch', () => {
    // ofetch takes the body under `body` too, but nothing here proves the callee is ofetch
    // rather than a file-local `const $fetch = …`, so no verdict is stated.
    const f = "await $fetch('/orders', { method: 'POST', body: { sku: 'x' } })";
    const read = readCallBody(f, f.indexOf('$fetch'), 'fetch');
    expect(read.kind).toBe('not-literal');
    expect(read).toMatchObject({ reason: expect.stringContaining('ofetch') });
  });




  it('deep template nesting stays bounded', () => {
    const deep = "fetch('/o', { method: 'POST', body: `" + '${`'.repeat(5000) + '`}'.repeat(5000) + "` })";
    expect(() => at(deep)).not.toThrow();
  });
});
