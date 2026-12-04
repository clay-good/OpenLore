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
    ['/v1/{a}]x', "fetch('/v1/q]x')"],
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

describe('pathPattern, second review', () => {
  it.each([
    ['/v1/orders', 'client.post("$baseUrl/v1/orders")'],
    ['/v1/orders', 'curl -X POST "$API_URL/v1/orders"'],
    ['/v1/orders', '"$this->base/v1/orders"'],
    ['/v1/orders/{id}', 'self._request("GET", f"/v1/orders/{order.id}")'],
    ['/v1/orders/{id}', '$"{_base}/v1/orders/{o.Id}"'],
    ['/v1/orders/{id}', "f\"/v1/orders/{order['id']}\""],
    ['/v1/orders', "api.post('v1/orders', { json: o })"],
    ['/v1/orders', '`${env.apiUrl}v1/orders`'],
    ['/v1/files/{name}.json', "request('GET', `/v1/files/${n}.json`)"],
    ['/v1/orders/{id}:cancel', '`/v1/orders/${id}:cancel`'],
    ['/v1/orders/{id}:cancel', '"/v1/orders/" + id + ":cancel"'],
    ['/v1/orders/{id}', '"/v1/orders/" << id'],
  ])('%s is mentioned by %s', (path, line) => {
    expect(pathPattern(path)!.test(line)).toBe(true);
  });

  it.each([
    ['/orders', "db.table('orders')"],
    ['/v1/files/{name}.json', "'/v1/files/a.yaml'"],
    ['/v1/orders/{id}:cancel', "'/v1/orders/7:refund'"],
  ])('%s is not mentioned by %s', (path, line) => {
    expect(pathPattern(path)!.test(line)).toBe(false);
  });
});

describe('pathPattern, third review', () => {
  it.each([
    ['/v1/{a}{b}{c}{d}.json', "'/v1/" + 'x'.repeat(1000)],
    ['/v1/{a}{b}{c}{d}{e}.json', "'/v1/" + 'x'.repeat(250)],
    ['/v1/{a}.{b}.{c}.{d}.json', "'/v1/" + 'x.'.repeat(500)],
  ])('stays fast on %s', (path, line) => {
    const re = pathPattern(path)!;
    const started = performance.now();
    re.test(line);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('still matches a segment of several parameters', () => {
    expect(pathPattern('/v1/{a}{b}.json')!.test("fetch(`/v1/${a}${b}.json`)")).toBe(true);
    expect(pathPattern('/v1/{a}.{b}.json')!.test("fetch(`/v1/${a}.${b}.json`)")).toBe(true);
  });
});

describe('pathPattern, format verbs', () => {
  it.each([
    ['/users/{id}', 'fmt.Sprintf("%s/users/%s", c.BaseURL, id)'],
    ['/users', '"%(base)s/users" % cfg'],
  ])('%s is mentioned by %s', (path, line) => {
    expect(pathPattern(path)!.test(line)).toBe(true);
  });
});
