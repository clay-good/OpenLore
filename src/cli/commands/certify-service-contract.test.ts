/**
 * The text renderer of `openlore certify-service-contract`: what a reader without `--json` is
 * told about the request-body check's own coverage (change: parse-clients-and-types-from-syntax).
 */

import { describe, it, expect } from 'vitest';
import { renderServiceContract } from './certify-service-contract.js';

describe('renderServiceContract', () => {
  it('counts the checked call sites as the sites the reader recorded minus the unread ones', () => {
    // It read `payload.checked`, a field the handler does not emit, and so printed `0 of 8
    // checked` beside findings that prove four were read.
    const out = renderServiceContract({
      payload: { callSites: 8, conforming: 2, notAssessed: 4 },
      findings: [{ code: 'contract-payload-missing-required', severity: 'warning', subject: 'a.ts:3', message: 'm' }],
    });
    expect(out).toContain('Request bodies: 4 of 8 call site(s) checked, 4 not assessed');
    expect(out).not.toContain('0 of 8');
  });

  it('prints each boundary reason as its own text', () => {
    // `incompleteBecause` holds `{ channel, detail }`; interpolating the entry printed
    // `⚠ [object Object]`, destroying the only reason text a non-JSON reader ever sees.
    const out = renderServiceContract({
      confidenceBoundary: {
        complete: false,
        incompleteBecause: [
          { channel: 'payload.notAssessedSites', detail: '4 request bodies were not checked.' },
          { channel: 'notAssessed', detail: 'Route parity was not assessed.' },
        ],
      },
    });
    expect(out).toContain('⚠ 4 request bodies were not checked.');
    expect(out).toContain('⚠ Route parity was not assessed.');
    expect(out).not.toContain('object Object');
  });
});
