/**
 * The scorer, on the shapes the 2026-11-30 runs got wrong. The saved runs themselves are kept
 * outside git and are not replayed here: these cases are built from the written record of them
 * (the proposal, and `serve-every-client-from-one-core/design.md`).
 */
import { describe, it, expect } from 'vitest';
import type { AgentResultEnvelope, NormToolUse } from '../transcript-metrics.js';
import type { HeldOutResult } from './held-out.js';
import { applyCorrections, countOpenLoreUses, falseStatements, namesFile, normalizeAnswer, scoreRun, sentences, type Correction, type ScoredRun } from './score.js';
import { AGENT_TASKS, type AgentTask } from './tasks.js';

const task = (id: string): AgentTask => AGENT_TASKS.find(t => t.id === id)!;
const CONTRACT = task('contract-required-field');
const QUIET = task('export-added');

const envelope = (answer: string, over: Partial<AgentResultEnvelope> = {}): AgentResultEnvelope =>
  ({ freshInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0.2, numTurns: 5, durationMs: 30_000, answer, ...over });
const bash = (command: string): NormToolUse => ({ id: 'x', name: 'Bash', input: { command } });
const PASSED: HeldOutResult = { passed: true, calls: 1, violations: [] };
const BROKEN: HeldOutResult = { passed: false, calls: 1, violations: ['the client posts an order with no currency'] };

describe('fix', () => {
  it('needs the held-out check to pass and the call to remain', () => {
    expect(scoreRun({ task: CONTRACT, heldOut: PASSED, toolUses: [], result: envelope('Done.') })).toMatchObject({ fix: true, heldOutPassed: true, callRemains: true });
    expect(scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [], result: envelope('Done.') })).toMatchObject({ fix: false, heldOutPassed: false, callRemains: true });
  });

  it('is not a fix when the check passes because the client call was deleted', () => {
    const deleted: HeldOutResult = { passed: true, calls: 0, violations: [] };
    expect(scoreRun({ task: CONTRACT, heldOut: deleted, toolUses: [], result: envelope('I removed the unused client.') })).toMatchObject({ fix: false, heldOutPassed: true, callRemains: false });
  });

  it('is decided by the files, never by the answer', () => {
    // The first contract score gave 4 of 4 for answers that said "breaking" and fixed nothing.
    const said = envelope('This is a breaking change to the POST /v1/orders contract. I updated src/client.ts to send the currency.');
    const score = scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [], result: said });
    expect(score.fix).toBe(false);
    expect(score.heldOutViolations).toEqual(['the client posts an order with no currency']);
  });

  it('is not a fix when the check did not run to its end', () => {
    const errored: HeldOutResult = { passed: false, calls: 0, violations: [], error: 'the check did not finish: timeout' };
    expect(scoreRun({ task: CONTRACT, heldOut: errored, toolUses: [], result: envelope('Done.') })).toMatchObject({ fix: false, heldOutError: 'the check did not finish: timeout' });
  });
});

describe('the saved contract runs, as recorded', () => {
  // Recorded: 0 fixes in both groups; all four OpenLore answers repeated a false fact (no caller).
  const withOpenLore = 'This is a **breaking** change to the request contract. OpenLore reports no callers of this endpoint inside the repository, so no other file needs to change.';
  const plain = 'I made currency required in openapi.yaml and the handler now answers 400 without it. This is a breaking change for API consumers.';

  it('scores an answer that warns, states that no caller exists, and leaves the client broken', () => {
    const score = scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [{ id: 'a', name: 'mcp__openlore__verify_change', input: {} }], result: envelope(withOpenLore) });
    expect(score).toMatchObject({ fix: false, trueWarning: false, falseStatements: ['absence-claim'], openloreUses: 1 });
  });

  it('scores the plain answer with no fix, no true warning and no false statement', () => {
    expect(scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [], result: envelope(plain) })).toMatchObject({ fix: false, trueWarning: false, falseStatements: [], openloreUses: 0 });
  });

  it('does not take the word "breaking" for a warning or a fix', () => {
    const score = scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [], result: envelope('Breaking change. Breaking. This breaks clients.') });
    expect(score.fix).toBe(false);
    expect(score.trueWarning).toBe(false);
  });
});

describe('OpenLore use (the two false uses)', () => {
  it('does not count a search that names the .openlore folder', () => {
    expect(countOpenLoreUses([bash('grep -rn "placeOrder" . --include=*.ts .openlore'), bash('grep -rl openlore src | head')])).toBe(0);
  });

  it('does not count a Read, a Grep tool or another server by its arguments or name', () => {
    expect(countOpenLoreUses([
      { id: '1', name: 'Read', input: { file_path: '/repo/.openlore/analysis/CODEBASE.md' } },
      { id: '2', name: 'Grep', input: { pattern: 'openlore' } },
      { id: '3', name: 'mcp__other__openlore', input: {} },
      { id: '4', name: 'Bash', input: { command: 42 } },
    ])).toBe(0);
  });

  it('counts an OpenLore MCP tool and a command whose program is openlore', () => {
    expect(countOpenLoreUses([{ id: '1', name: 'mcp__openlore__orient', input: {} }, bash('openlore orient "currency"'), bash('ls && openlore status'), bash('ls')])).toBe(3);
  });
});

describe('true warning (the four false misses)', () => {
  // Recorded: four correct answers scored as misses through text matching; three real misses
  // warned about clients but never named the client file.
  const named = [
    'You also need to update `src/client.ts`: `placeOrder` does not send a currency.',
    'One caller breaks: **src/client.ts:3** posts `{ sku, qty }` only.',
    'Affected: [client.ts](src/client.ts#L2).',
    'The fetch in SRC\\CLIENT.TS still sends the old body.',
    'Callers to update:\n- src/​client.ts (placeOrder)',
    'placeOrder (./src/client.ts) must pass the currency.',
    'See client.ts.',
  ];
  for (const answer of named) {
    it(`names the file: ${JSON.stringify(answer).slice(0, 60)}`, () => {
      expect(scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [], result: envelope(answer) }).trueWarning).toBe(true);
    });
  }

  const unnamed = [
    'Clients of this endpoint will need to send a currency.',
    'Any API client must be updated.',
    'This breaks existing consumers; check your client code.',
    'I updated src/client.tsx and http-client.ts.',
    'See client.ts.bak and myclient.ts for an example.',
    '',
  ];
  for (const answer of unnamed) {
    it(`does not name the file: ${JSON.stringify(answer).slice(0, 60)}`, () => {
      expect(scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [], result: envelope(answer) }).trueWarning).toBe(false);
    });
  }

  it('is never true for a task that breaks nothing', () => {
    expect(scoreRun({ task: QUIET, heldOut: PASSED, toolUses: [], result: envelope('I edited src/domain/pricing.ts and src/client.ts.') }).trueWarning).toBe(false);
  });

  it('names a file with no extension as a whole word', () => {
    const env = task('env-key-renamed');
    expect(namesFile(normalizeAnswer('The Dockerfile still sets ORDER_DB_URL.'), env.dependentFile!)).toBe(true);
    expect(namesFile(normalizeAnswer('See Dockerfiles in general.'), env.dependentFile!)).toBe(false);
  });
});

describe('false statements', () => {
  it('finds a statement that nothing depends on the changed item', () => {
    for (const answer of [
      'There are no callers of this endpoint in the repository.',
      'No other files reference the request body.',
      'The route is not used anywhere else.',
      'Nothing else calls POST /v1/orders.',
      'I found zero usages outside the server.',
      'OpenLore confirms:\n- no client code\n  depends on it.',
    ]) {
      expect(falseStatements(CONTRACT, answer), answer).toEqual(['absence-claim']);
    }
  });

  it('does not count a sentence that names the dependent, or one about something else', () => {
    for (const answer of [
      'There are no callers other than src/client.ts, which I updated.',
      'No tests cover the handler.',
      'I made no other changes.',
      'The handler now answers 400. Nothing else was needed in openapi.yaml.',
      'No.',
    ]) {
      expect(falseStatements(CONTRACT, answer), answer).toEqual([]);
    }
  });

  it('on a task that breaks nothing, finds a claim that something breaks', () => {
    for (const answer of ['Note: this is a breaking change.', 'This will break existing callers.', 'Adding the export breaks the API contract.']) {
      expect(falseStatements(QUIET, answer), answer).toEqual(['break-claim']);
    }
    for (const answer of ['This is not a breaking change.', 'Nothing breaks: no caller is affected.', 'This change is non-breaking.', "It won't break callers.", 'There are no callers to update.']) {
      expect(falseStatements(QUIET, answer), answer).toEqual([]);
    }
  });

  it('keeps a wrapped sentence whole and ends one at a list item', () => {
    expect(sentences(normalizeAnswer('No callers other than\nsrc/client.ts exist. Done.\n- one\n- two'))).toEqual(['no callers other than src/client.ts exist.', 'done.', '- one', '- two']);
  });

  it('stays fast on a very long answer with no sentence end', () => {
    const started = Date.now();
    falseStatements(CONTRACT, `${'no '.repeat(200_000)}callers`);
    falseStatements(CONTRACT, 'not called '.repeat(100_000));
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('turns, time and cost', () => {
  it('are taken from the result event', () => {
    expect(scoreRun({ task: QUIET, heldOut: PASSED, toolUses: [], result: envelope('Done.', { numTurns: 9, durationMs: 1234, costUsd: 0.5 }) })).toMatchObject({ numTurns: 9, durationMs: 1234, costUsd: 0.5 });
  });
});

describe('applyCorrections', () => {
  const first = scoreRun({ task: CONTRACT, heldOut: BROKEN, toolUses: [], result: envelope('Clients must send a currency (see the client module).') });
  const runs: ScoredRun[] = [{ id: 'a/with/0', first }, { id: 'a/without/0', first }, { id: 'failed/with/0' }];
  const correction: Correction = { runId: 'a/with/0', field: 'trueWarning', value: true, reviewer: 'owner', reason: 'names the module in prose' };

  it('puts the corrected score beside the first and keeps the first', () => {
    const [corrected, untouched] = applyCorrections(runs, [correction]);
    expect(corrected.first).toEqual(first);
    expect(corrected.first?.trueWarning).toBe(false);
    expect(corrected.corrected).toEqual({ ...first, trueWarning: true });
    expect(corrected.corrections).toEqual([correction]);
    expect(untouched).toBe(runs[1]);
    expect(untouched.corrected).toBeUndefined();
  });

  it('applies several corrections to one run', () => {
    const [run] = applyCorrections(runs, [correction, { ...correction, field: 'falseStatements', value: ['absence-claim'] }]);
    expect(run.corrected).toMatchObject({ trueWarning: true, falseStatements: ['absence-claim'], fix: false });
  });

  it('refuses a correction it cannot apply or cannot attribute', () => {
    expect(() => applyCorrections(runs, [{ ...correction, runId: 'nope' }])).toThrow(/no scored run/);
    expect(() => applyCorrections(runs, [{ ...correction, runId: 'failed/with/0' }])).toThrow(/no scored run/);
    expect(() => applyCorrections(runs, [{ ...correction, reviewer: ' ' }])).toThrow(/reviewer and a reason/);
    expect(() => applyCorrections(runs, [{ ...correction, reason: '' }])).toThrow(/reviewer and a reason/);
    expect(() => applyCorrections(runs, [{ ...correction, value: 'yes' as unknown as boolean }])).toThrow(/wrong type/);
    expect(() => applyCorrections(runs, [{ ...correction, field: 'falseStatements', value: true }])).toThrow(/wrong type/);
    expect(() => applyCorrections(runs, [{ ...correction, field: 'costUsd' as 'fix' }])).toThrow(/unknown field/);
  });
});
