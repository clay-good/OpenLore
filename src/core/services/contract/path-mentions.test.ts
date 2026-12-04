/**
 * Which source lines mention an operation's path (change: fix-unproven-absence-verdicts). A miss
 * lets "no caller" stand while a client exists; a false mention makes every answer unverifiable.
 */
import { describe, it, expect } from 'vitest';
import { pathPattern } from './path-mentions.js';

describe('pathPattern', () => {
  it.each([
    // Clients the extractor cannot read, in several languages.
    ['/v1/orders/{id}', "fetch('/v1/orders/' + id)"],
    ['/v1/orders/{id}', 'fetch(`${B}/v1/orders/${id}`)'],
    ['/v1/orders/{id}', 'HTTP.get("#{BASE}/v1/orders/#{id}")'],
    ['/v1/orders/{id}', 'string.Format("/v1/orders/{0}", id)'],
    ['/v1/orders/{id}', '"\\(base)/v1/orders/\\(id)"'],
    ['/v1/orders/{id}', '"/v1/orders/" . $id'],
    ['/v1/orders/{id}', "'/v1/orders/{}'.format(id)"],
    ['/v1/orders/{id}', "'https://api.example.com/api/v1/orders/7'"],
    ['/v1/orders/{id}', "'/api/v1/orders/7'"],
    ['/orders', "fetch(BASE + '/orders')"],
    ['/v1/orders', "fetch('/v1/orders')"],
    ['/v1/orders', "fetch('/v1/orders/')"],
    ['/v1/orders', "fetch('/v1/orders?x=1')"],
  ])('%s is mentioned by %s', (path, line) => {
    expect(pathPattern(path)!.test(line)).toBe(true);
  });

  it.each([
    // Module specifiers and file paths, not requests.
    ['/orders', "import { r } from './orders';"],
    ['/orders', "import x from '@/pages/orders'"],
    ['/orders', "import('../views/orders')"],
    ['/orders', '"github.com/acme/shop/orders"'],
    ['/orders', "'fixtures/orders'"],
    // A longer path: an item, or a sub-resource.
    ['/v1/orders', "fetch('/v1/orders/' + id)"],
    ['/v1/orders', "fetch('/v1/orders/items')"],
  ])('%s is not mentioned by %s', (path, line) => {
    expect(pathPattern(path)!.test(line)).toBe(false);
  });

  it('has no pattern for a path of parameters only', () => {
    expect(pathPattern('/{a}/{b}')).toBeNull();
  });

  it('stays fast on many parameter segments', () => {
    const k = 24;
    const re = pathPattern('/a' + '/{p}'.repeat(k) + '/z')!;
    const started = performance.now();
    re.test("'/a" + '/:x'.repeat(k) + "/q'");
    expect(performance.now() - started).toBeLessThan(200);
  });
});
