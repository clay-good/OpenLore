/**
 * The digest of what the accuracy check measures with (change: gate-releases-on-agent-outcomes,
 * task 1.5): the committed fixtures, the edit-case table, and the source of the checker and its
 * oracles. The baseline records it, so a change to any of them is a baseline change, and any such
 * change needs the owner's label. The checker runs from the pull request's own head, so without its
 * source here a pull request could weaken an oracle and leave the baseline as it is (round 2 review).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EDIT_CASES, ORDERS_SERVICE } from './edit-cases.js';
import { PY_CALL_SHAPES, TS_CALL_SHAPES } from './fixtures.js';

/** The checker and oracle sources, from the repository root. */
export const CHECKER_FILES = [
  'scripts/check-accuracy.ts',
  'scripts/check-absence-verdicts.ts',
  'scripts/check-call-site-recall.ts',
  'scripts/check-python-call-sites.ts',
  'src/bench/accuracy/baseline.ts',
  'src/bench/accuracy/digest.ts',
  'src/bench/accuracy/edit-cases.ts',
  'src/bench/accuracy/edit-replay.ts',
  'src/bench/accuracy/fixtures.ts',
  'src/bench/accuracy/sample.ts',
  'src/bench/accuracy/ts-oracle.ts',
] as const;

const REPO = join(import.meta.dirname, '../../..');

export function fixtureDigest(): string {
  const hash = createHash('sha256').update(JSON.stringify({ EDIT_CASES, ORDERS_SERVICE, TS_CALL_SHAPES, PY_CALL_SHAPES }));
  // Line endings are normalized: a Windows checkout must give the same digest.
  for (const f of CHECKER_FILES) hash.update(`\0${f}\0`).update(readFileSync(join(REPO, f), 'utf8').replace(/\r\n/g, '\n'));
  return hash.digest('hex');
}
