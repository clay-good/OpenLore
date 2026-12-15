/**
 * The Pi extension runs inside the user's project, and the project is untrusted input. A program
 * named only `openlore` or started through `npx` is resolved by that directory: `npx` prefers the
 * project's `node_modules/.bin`, and on Windows the command interpreter looks in the current
 * directory before PATH. So every OpenLore process the extension starts must be its own CLI, run
 * with its own Node.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The source with comments blanked, so a mention in prose is not a finding. */
function code(): string {
  return readFileSync(join(import.meta.dirname, 'extension.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('Pi extension subprocesses', () => {
  it('never starts a program by a name the project directory can resolve', () => {
    const offenders = [...code().matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|trySpawn)\(\s*(['"`])(openlore|npx|npm|cmd\.exe|cmd)\1/g)]
      .map(match => match[0]);
    expect(offenders).toEqual([]);
  });

  it('starts the analyze run from its own CLI entry', () => {
    expect(code()).toMatch(/spawn\(process\.execPath, \[cliEntry, 'analyze'\]/);
  });
});
