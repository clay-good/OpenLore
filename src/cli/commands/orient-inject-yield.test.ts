/**
 * The prompt-submitted moment records the briefing lines it printed, and only once printed
 * (change: add-pushed-evidence-yield). Real filesystem; stdin and the briefing are supplied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stdin = vi.hoisted(() => ({ raw: '' }));
vi.mock('../../utils/stdin.js', () => ({ readStdin: async () => stdin.raw }));
const LINE = { kind: 'briefing-function' as const, files: ['src/f.ts'], symbols: [{ name: 'f', file: 'src/f.ts' }] };
vi.mock('./orient-inject.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./orient-inject.js')>()),
  // A briefing that printed one function line.
  buildInjection: async (_d: string, _p: string, _cb: unknown, pushed?: unknown[]) => { pushed?.push(LINE); return '[OpenLore] briefing'; },
}));

import { injectOutput, printPromptOutput, TIMED_OUT, type PromptDelivery } from './orient.js';
import { readSession } from '../../core/services/hook-session.js';

let root = '';
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'olinjectyield-')));
  mkdirSync(join(root, '.openlore'));
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe('prompt-submitted evidence record', () => {
  it('the briefing fills the delivery with its printed lines and the session id', async () => {
    stdin.raw = JSON.stringify({ session_id: 's1', prompt: 'change `f`' });
    const delivery: PromptDelivery = { pushed: [] };
    expect(await injectOutput(root, undefined, undefined, false, undefined, delivery)).toContain('briefing');
    expect(delivery).toEqual({ sessionId: 's1', pushed: [LINE] });
    // Nothing is recorded yet: the caller records after printing.
    expect(readSession(root, 's1').pushed).toBeUndefined();
  });

  it('prints first, then records; a passed limit or empty output records nothing', async () => {
    const delivery: PromptDelivery = { sessionId: 's1', pushed: [LINE] };
    await printPromptOutput(root, TIMED_OUT, delivery, () => { throw new Error('printed'); });
    await printPromptOutput(root, '', delivery, () => { throw new Error('printed'); });
    expect(readSession(root, 's1').pushed).toBeUndefined();
    const order: string[] = [];
    await printPromptOutput(root, 'text', delivery, (t) => { order.push(`print:${t}`); order.push(`recorded:${readSession(root, 's1').pushed ? 'yes' : 'no'}`); });
    expect(order).toEqual(['print:text', 'recorded:no']);
    expect(Object.values(readSession(root, 's1').pushed ?? {})).toMatchObject([{ moment: 'prompt-submitted', ...LINE }]);
  });
});
