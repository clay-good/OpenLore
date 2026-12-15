/**
 * generate-client-support.ts — write the client support table into docs/install.md (change:
 * serve-every-client-from-one-core, task 5.1). The table comes from the saved live runs under
 * bench/client-runs/ and the replay tests named in src/core/services/client-support.ts.
 *
 *   npm run docs:client-support            write the table, print the README claim
 *   npm run docs:client-support -- --check exit 1 when the table or the README claim is out of date
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateClientSupport, withSupportTable } from '../src/core/services/client-support.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const docPath = join(repoRoot, 'docs', 'install.md');
const { table, claim, problems } = generateClientSupport(repoRoot);
for (const p of problems) console.error(`saved run not counted — ${p}`);

const doc = readFileSync(docPath, 'utf8');
const next = withSupportTable(doc, table);
if (next === undefined) {
  console.error('docs/install.md has no client-support markers');
  process.exit(1);
}
const readmeHasClaim = readFileSync(join(repoRoot, 'README.md'), 'utf8').replace(/\s+/g, ' ').includes(claim);
if (process.argv.includes('--check')) {
  if (next !== doc) console.error('docs/install.md: the client support table is out of date');
  if (!readmeHasClaim) console.error(`README.md must say: ${claim}`);
  process.exit(next === doc && readmeHasClaim && !problems.length ? 0 : 1);
}
if (next !== doc) writeFileSync(docPath, next);
console.log(next === doc ? 'docs/install.md: the table is up to date' : 'docs/install.md: the table was written');
console.log(readmeHasClaim ? 'README.md: the claim is up to date' : `README.md must say (edit it by hand): ${claim}`);
