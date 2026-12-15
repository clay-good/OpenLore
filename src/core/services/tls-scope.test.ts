/**
 * Guards for scoped TLS relaxation.
 *
 * These assert the two runtime behaviours the design depends on, rather than
 * assuming them:
 *   - deleting NODE_TLS_REJECT_UNAUTHORIZED genuinely re-enables verification
 *     (Node does not cache the previous value), and
 *   - restoring it after `fetch()` resolves does not break an in-flight response
 *     body, because verification happens during the handshake.
 *
 * If either stopped holding, `withRelaxedTls` would silently be either useless or
 * harmful, and nothing else in the suite would notice.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:https';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EMBED_TLS_ENV,
  LLM_TLS_ENV,
  allowInsecureTls,
  embeddingTlsRelaxed,
  envTlsOptOut,
  isInsecureTlsAllowed,
  llmTlsRelaxed,
  withRelaxedTls,
  resetTlsScopeForTests,
} from './tls-scope.js';

const ENV_KEY = 'NODE_TLS_REJECT_UNAUTHORIZED';

describe('tls-scope: state machine', () => {
  beforeEach(() => resetTlsScopeForTests());
  afterEach(() => resetTlsScopeForTests());

  it('is a no-op until the user opts in', async () => {
    expect(isInsecureTlsAllowed()).toBe(false);
    let seen: string | undefined = 'unset';
    await withRelaxedTls(async () => {
      seen = process.env[ENV_KEY];
    });
    // Never touched the variable, because nothing opted in.
    expect(seen).toBeUndefined();
    expect(process.env[ENV_KEY]).toBeUndefined();
  });

  it('relaxes only inside the scope and restores afterwards', async () => {
    allowInsecureTls('test');
    expect(process.env[ENV_KEY]).toBeUndefined(); // opting in alone changes nothing

    let inside: string | undefined;
    await withRelaxedTls(async () => {
      inside = process.env[ENV_KEY];
    });

    expect(inside).toBe('0');
    expect(process.env[ENV_KEY]).toBeUndefined();
  });

  it('restores even when the wrapped call throws', async () => {
    allowInsecureTls('test');
    await expect(withRelaxedTls(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(process.env[ENV_KEY]).toBeUndefined();
  });

  it('keeps the scope open until the LAST concurrent request finishes', async () => {
    allowInsecureTls('test');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    const slow = withRelaxedTls(async () => { await gate; return process.env[ENV_KEY]; });
    // A second, fast request opens and closes while `slow` is still in flight.
    const fast = await withRelaxedTls(async () => process.env[ENV_KEY]);

    expect(fast).toBe('0');
    // The inner scope closing must NOT have restored verification under `slow`.
    expect(process.env[ENV_KEY]).toBe('0');

    release();
    expect(await slow).toBe('0');
    expect(process.env[ENV_KEY]).toBeUndefined();
  });

  it('announces once, and not at all when the caller owns the message', () => {
    const written: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = ((c: string) => { written.push(String(c)); return true; }) as never;
    try {
      // The CLI prints its own quiet-aware notice, so the helper must stay silent —
      // and must not let a later opt-in in the same run print a duplicate.
      allowInsecureTls('--insecure', { announce: false });
      allowInsecureTls('config skipSslVerify');
    } finally {
      (process.stderr as { write: unknown }).write = orig as never;
    }
    expect(written.join('')).toBe('');
    expect(isInsecureTlsAllowed()).toBe(true);
  });

  it('announces exactly once when it owns the message', () => {
    const written: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = ((c: string) => { written.push(String(c)); return true; }) as never;
    try {
      allowInsecureTls('reason one');
      allowInsecureTls('reason two');
    } finally {
      (process.stderr as { write: unknown }).write = orig as never;
    }
    expect(written.filter((l) => l.includes('WARNING')).length).toBe(1);
  });

  it('restores a pre-existing value verbatim rather than deleting it', async () => {
    process.env[ENV_KEY] = '1';
    allowInsecureTls('test');
    await withRelaxedTls(async () => undefined);
    expect(process.env[ENV_KEY]).toBe('1');
  });
});

/**
 * Generate a throwaway self-signed cert at run time via openssl.
 *
 * Deliberately NOT a committed fixture: a checked-in private key is exactly what
 * secret scanning exists to reject, and push protection would block it. Generating
 * per-run keeps no key material in the repository. Skips cleanly where openssl is
 * unavailable rather than failing.
 */
function makeSelfSigned(): { key: string; cert: string } | null {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'openlore-tls-'));
    const keyPath = join(dir, 'k.pem');
    const certPath = join(dir, 'c.pem');
    const r = spawnSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
       '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'],
      { stdio: 'ignore' }
    );
    if (r.status !== 0) return null;
    return { key: readFileSync(keyPath, 'utf-8'), cert: readFileSync(certPath, 'utf-8') };
  } catch {
    return null;
  }
}

const tlsFixture = makeSelfSigned();

describe('tls-scope: real TLS behaviour', () => {
  let server: Server | undefined;

  beforeEach(() => resetTlsScopeForTests());
  afterEach(() => {
    server?.close();
    server = undefined;
    resetTlsScopeForTests();
  });

  // The whole design rests on these two Node behaviours. Asserted against a real
  // handshake, not mocked: a mock would keep passing if either changed.
  it.skipIf(!tlsFixture)(
    'rejects a self-signed cert outside the scope, accepts inside, and re-rejects after',
    async () => {
      const { key, cert } = tlsFixture!;
      server = createServer({ key, cert }, (_req, res) => {
        res.writeHead(200);
        res.write('chunk1');
        // Finish the body AFTER the scope has closed, proving the restore does not
        // interrupt an in-flight response.
        setTimeout(() => res.end('chunk2'), 50);
      });
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
      const port = (server.address() as { port: number }).port;
      const url = `https://127.0.0.1:${port}/`;

      // 1. Strict by default.
      await expect(fetch(url)).rejects.toThrow();

      // 2. Relaxed only inside the scope.
      allowInsecureTls('test');
      const res = await withRelaxedTls(() => fetch(url));
      expect(res.status).toBe(200);

      // 3. Verification is already restored while the body is still streaming.
      expect(process.env[ENV_KEY]).toBeUndefined();
      expect(await res.text()).toBe('chunk1chunk2');

      // 4. A NEW request is rejected again — the relaxation did not persist.
      await expect(fetch(url)).rejects.toThrow();
    },
    20_000
  );
});

/**
 * The operator's TLS opt-out is deliberately SCOPED per surface: an internal
 * self-signed embedding server must not drag the LLM provider's (valid) certificate
 * verification down with it. There is intentionally no global union key — see the
 * rationale on `envTlsOptOut`.
 */
describe('envTlsOptOut — scoped operator opt-out', () => {
  beforeEach(() => {
    delete process.env[EMBED_TLS_ENV];
    delete process.env[LLM_TLS_ENV];
  });
  afterEach(() => {
    delete process.env[EMBED_TLS_ENV];
    delete process.env[LLM_TLS_ENV];
  });

  it('is off when the variable is unset', () => {
    expect(envTlsOptOut(EMBED_TLS_ENV)).toBe(false);
    expect(envTlsOptOut(LLM_TLS_ENV)).toBe(false);
  });

  it('accepts "1" and "true", and nothing else', () => {
    for (const affirmative of ['1', 'true']) {
      process.env[EMBED_TLS_ENV] = affirmative;
      expect(envTlsOptOut(EMBED_TLS_ENV)).toBe(true);
    }
    // A truthy-looking value that is not one of the two accepted spellings must not
    // silently disable verification — failing closed is the safe direction here.
    for (const other of ['yes', 'TRUE', 'on', '0', 'false', '']) {
      process.env[EMBED_TLS_ENV] = other;
      expect(envTlsOptOut(EMBED_TLS_ENV)).toBe(false);
    }
  });

  it('does not leak across surfaces: the embedding key never relaxes the LLM', () => {
    process.env[EMBED_TLS_ENV] = '1';
    expect(envTlsOptOut(EMBED_TLS_ENV)).toBe(true);
    expect(envTlsOptOut(LLM_TLS_ENV)).toBe(false);
  });

  it('does not leak across surfaces: the LLM key never relaxes embeddings', () => {
    process.env[LLM_TLS_ENV] = '1';
    expect(envTlsOptOut(LLM_TLS_ENV)).toBe(true);
    expect(envTlsOptOut(EMBED_TLS_ENV)).toBe(false);
  });
});

/**
 * Surface isolation asserted at the REAL boundary — an actual TLS handshake against a
 * self-signed server — rather than only on the reader's return value. A reader-level
 * assertion would keep passing if a request site forgot to consult it, which is exactly
 * the defect this change fixes (six sites passed an explicit `false` or nothing at all).
 *
 * Covers spec `operator-tls-trust`:
 *   - Relaxing embeddings leaves LLM verification intact
 *   - Relaxing the LLM leaves embedding verification intact
 *   - An unrecognised value fails closed
 *   - The operator's environment is honoured where no flag can reach
 *   - A long-running daemon does not stay unverified
 */
describe('tls-scope: scoped opt-out at the real TLS boundary', () => {
  let server: Server | undefined;
  let url = '';

  beforeEach(async () => {
    resetTlsScopeForTests();
    if (!tlsFixture) return;
    const { key, cert } = tlsFixture;
    server = createServer({ key, cert }, (_req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    url = `https://127.0.0.1:${(server.address() as { port: number }).port}/`;
  });
  afterEach(() => {
    server?.close();
    server = undefined;
    resetTlsScopeForTests();
  });

  it.skipIf(!tlsFixture)(
    'an embedding opt-out reaches embedding requests and NOT LLM requests',
    async () => {
      process.env[EMBED_TLS_ENV] = '1';

      const embedRes = await withRelaxedTls(() => fetch(url), embeddingTlsRelaxed());
      expect(embedRes.status).toBe(200);

      // The LLM surface must still verify: an internal embedding server says nothing
      // about the certificate an LLM vendor presents.
      await expect(withRelaxedTls(() => fetch(url), llmTlsRelaxed())).rejects.toThrow();
    },
    20_000
  );

  it.skipIf(!tlsFixture)(
    'an LLM opt-out reaches LLM requests and NOT embedding requests',
    async () => {
      process.env[LLM_TLS_ENV] = '1';

      const llmRes = await withRelaxedTls(() => fetch(url), llmTlsRelaxed());
      expect(llmRes.status).toBe(200);

      await expect(withRelaxedTls(() => fetch(url), embeddingTlsRelaxed())).rejects.toThrow();
    },
    20_000
  );

  // KNOWN GAP, pinned with `it.fails` so the suite says when it closes. The relaxation is the
  // process-wide NODE_TLS_REJECT_UNAUTHORIZED, so while one surface's scope is open a request on
  // the OTHER surface that starts in that window is not verified either. operator-tls-trust
  // (TlsOptOutIsScopedToOneSurfaceWithNoUnionSwitch) requires that it still verifies. Closing the
  // gap needs per-request TLS options (a dispatcher per surface), which the built-in fetch does
  // not take from this module today. When that lands this test passes: drop `.fails`.
  it.fails(
    'KNOWN GAP: an LLM request that starts while an embedding request is in flight still verifies',
    async () => {
      if (!tlsFixture) throw new Error('no TLS fixture: counted as the expected failure');
      process.env[EMBED_TLS_ENV] = '1';

      let releaseEmbedding!: () => void;
      const embeddingInFlight = new Promise<void>((resolve) => { releaseEmbedding = resolve; });
      let llmOutcome: 'verified-and-rejected' | 'accepted-unverified' | undefined;
      await withRelaxedTls(async () => {
        // The embedding scope is open. An LLM-surface request starts now, with no LLM opt-out.
        llmOutcome = await withRelaxedTls(() => fetch(url), llmTlsRelaxed())
          .then(() => 'accepted-unverified' as const, () => 'verified-and-rejected' as const);
        releaseEmbedding();
        await embeddingInFlight;
      }, embeddingTlsRelaxed());

      expect(llmOutcome).toBe('verified-and-rejected');
    },
    20_000
  );

  it.skipIf(!tlsFixture)(
    'the env lever works with no CLI flag in play — the daemon / git-hook case',
    async () => {
      expect(isInsecureTlsAllowed()).toBe(false); // nothing granted a process-wide capability
      process.env[LLM_TLS_ENV] = 'true';

      const res = await withRelaxedTls(() => fetch(url), llmTlsRelaxed());
      expect(res.status).toBe(200);

      // ...and it did not leave verification off behind it (the long-lived daemon case).
      expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
      await expect(fetch(url)).rejects.toThrow();
    },
    20_000
  );

  it.skipIf(!tlsFixture)(
    'an unrecognised value fails closed at the handshake, not just in the reader',
    async () => {
      process.env[LLM_TLS_ENV] = 'yes';
      process.env[EMBED_TLS_ENV] = 'on';

      await expect(withRelaxedTls(() => fetch(url), llmTlsRelaxed())).rejects.toThrow();
      await expect(withRelaxedTls(() => fetch(url), embeddingTlsRelaxed())).rejects.toThrow();
    },
    20_000
  );

  it.skipIf(!tlsFixture)(
    'a CLI --insecure still reaches both surfaces (it is the operator too)',
    async () => {
      allowInsecureTls('test');
      expect((await withRelaxedTls(() => fetch(url), llmTlsRelaxed())).status).toBe(200);
      expect((await withRelaxedTls(() => fetch(url), embeddingTlsRelaxed())).status).toBe(200);
    },
    20_000
  );
});
