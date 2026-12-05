/**
 * Which changed files each check covers (change: make-stop-quiet-and-fast, task 1.4). A check is
 * named incomplete only on a diff it could have found something in.
 */
import { describe, expect, it } from 'vitest';
import { checkCoversDiff, COVERED_CHECKS } from './check-coverage.js';

describe('checkCoversDiff', () => {
  it('a Markdown-only diff gives the code checks nothing to read', () => {
    const diff = ['README.md', 'docs/guide.md'];
    for (const check of ['structural_diff', 'public_surface', 'architecture', 'import_cycles', 'test_evidence', 'contract_payload']) {
      expect(checkCoversDiff(check, diff), check).toBe(false);
    }
    // A credential or a generated file can be in any file, so those two still cover it.
    expect(checkCoversDiff('generated_file_guard', diff)).toBe(true);
    expect(checkCoversDiff('secret_added', diff)).toBe(true);
    // A requirement is written in Markdown, so a spec edit can drift it.
    expect(checkCoversDiff('check_spec_drift', diff)).toBe(true);
  });

  it('a code diff covers every check', () => {
    for (const check of COVERED_CHECKS) expect(checkCoversDiff(check, ['src/a.ts']), check).toBe(true);
  });

  it('a manifest or lockfile change covers the reference check', () => {
    expect(checkCoversDiff('phantom_references', ['package.json'])).toBe(true);
    expect(checkCoversDiff('phantom_references', ['go.mod'])).toBe(true);
    expect(checkCoversDiff('phantom_references', ['LICENSE'])).toBe(false);
  });

  it('an infrastructure change covers the env check but not the surface', () => {
    expect(checkCoversDiff('env_declarations', ['deploy/main.tf'])).toBe(true);
    expect(checkCoversDiff('env_declarations', ['docker-compose.yml'])).toBe(true);
    expect(checkCoversDiff('public_surface', ['deploy/main.tf'])).toBe(false);
  });

  it('a schema change covers the service contract', () => {
    expect(checkCoversDiff('service_contract', ['api/openapi.yaml'])).toBe(true);
    expect(checkCoversDiff('service_contract', ['api/orders.proto'])).toBe(true);
    expect(checkCoversDiff('service_contract', ['README.md'])).toBe(false);
  });

  it('a check the table does not know covers every diff: a new check is named until it says otherwise', () => {
    expect(checkCoversDiff('a_new_check', ['README.md'])).toBe(true);
  });

  it('an empty diff covers nothing a check could read', () => {
    expect(checkCoversDiff('public_surface', [])).toBe(false);
    expect(checkCoversDiff('secret_added', [])).toBe(false);
  });
});

describe('the table stays in step with the receipt (round 1 review)', () => {
  /**
   * The dangerous direction is a check the receipt names that this table does not: `checkCoversDiff`
   * returns true for an unknown name, so the check is always reported — safe — but a check RENAMED
   * on one side only would leave a stale entry that still matches nothing, and the real name would
   * stop being filtered at all. Either way the two lists must be the same, and no test could see
   * that from the values alone, so the receipt's own source is read.
   */
  it('names exactly the checks verify_change can report incomplete', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./verify-change.ts', import.meta.url), 'utf8');
    const start = src.indexOf('const incompleteRaw: string[] = [');
    expect(start, 'the incompleteRaw list moved: this guard must be pointed at it again').toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf('\n  ];', start));
    const named = [...new Set([...body.matchAll(/\['([a-z_]+)'\]/g)].map(m => m[1]))].sort();
    expect(named.length).toBeGreaterThan(10);
    expect(named).toEqual([...COVERED_CHECKS].sort());
  });

  /**
   * The table restates a few patterns the checks own, because the hook may not load a check module
   * (`hook-fail-open.test.ts`). The test may, so the originals are the oracle here: every path the
   * owner recognizes must be a path the table covers.
   */
  it('is a superset of each check own predicate', async () => {
    const { checkConfigKind } = await import('../check-weakening.js');
    const { isDockerfilePath } = await import('../../analyzer/language-detection.js');
    const configs = [
      '.github/workflows/ci.yml', '.gitlab-ci.yml', '.eslintignore', '.stylelintignore', '.eslintrc.json',
      'eslint.config.mjs', '.golangci.yml', 'ruff.toml', '.flake8', '.pylintrc', 'pylintrc', 'mypy.ini',
      'biome.jsonc', '.nycrc', '.c8rc.json', '.coveragerc', 'codecov.yml', 'vitest.config.ts',
      'jest.config.json', '.mocharc.json', 'pytest.ini', 'package.json', 'pyproject.toml', 'setup.cfg', 'tox.ini',
    ];
    for (const p of configs) {
      // Only a path the owner itself calls a check config is required of the table.
      if (checkConfigKind(p) === null) continue;
      expect(checkCoversDiff('check_weakening', [p]), `check_weakening misses ${p}`).toBe(true);
    }
    for (const p of ['Dockerfile', 'Containerfile', 'api.dockerfile', 'docker/Dockerfile.prod']) {
      if (!isDockerfilePath(p)) continue;
      expect(checkCoversDiff('env_declarations', [p]), `env_declarations misses ${p}`).toBe(true);
    }
    // The edge delta's own two patterns, which architecture and import_cycles are built on.
    const FILE_RESOLVED = /\.(?:[cm]?[jt]sx?|py|pyw|java)$/i;
    const PACKAGE_RESOLVED = /\.(?:go|rs|cs|rb|php|swift|scala|kts?|dart|ex|exs|hs|ml|fs|c|cc|cpp|h|hpp)$/i;
    const src = (await import('node:fs')).readFileSync(new URL('../diff-structure-checks.ts', import.meta.url), 'utf8');
    expect(src, 'the edge delta import patterns changed: update check-coverage.ts and this test').toContain(`const FILE_RESOLVED = ${FILE_RESOLVED.toString()}`);
    expect(src).toContain(`const PACKAGE_RESOLVED = ${PACKAGE_RESOLVED.toString()}`);
    for (const p of ['a.pyw', 'a.hs', 'a.ml', 'a.fs', 'a.go', 'a.kt', 'a.ex', 'a.cpp']) {
      expect(FILE_RESOLVED.test(p) || PACKAGE_RESOLVED.test(p)).toBe(true);
      for (const check of ['architecture', 'import_cycles']) {
        expect(checkCoversDiff(check, [p]), `${check} misses ${p}`).toBe(true);
      }
    }
  });

  it('fails when checkConfigKind itself gains a pattern', async () => {
    // The path list above can only test the patterns somebody remembered to add to it: a new
    // pattern in the owner is simply absent from it and nothing fails (round 2 review). The owner's
    // own text is pinned instead, so widening it is a decision, not an accident.
    const { createHash } = await import('node:crypto');
    // Line endings are normalized first: a CRLF checkout found no `\n}\n` and hashed the empty
    // string, so the guard failed on Windows for a reason that has nothing to do with the table.
    const owner = (await import('node:fs')).readFileSync(new URL('../check-weakening.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const from = owner.indexOf('export function checkConfigKind');
    expect(from, 'checkConfigKind moved or was renamed').toBeGreaterThan(-1);
    const end = owner.indexOf('\n}\n', from);
    expect(end, 'checkConfigKind body has no closing brace at column 0').toBeGreaterThan(from);
    const body = owner.slice(from, end + 3);
    expect(
      createHash('sha256').update(body).digest('hex'),
      'checkConfigKind changed: widen isCheckConfig in check-coverage.ts to stay a superset, add the new paths to `configs` above, then re-pin this hash',
    ).toBe('e58ba1fccbe363faa9e0e0b220c1eca5266ad50c240aba1c9c0a13df33935510');
  });

  it('covers the file kinds each check really reads', () => {
    // Every row here was a real miss in round 1: the check reads the file, the table said it did not.
    expect(checkCoversDiff('check_weakening', ['package.json'])).toBe(true);
    expect(checkCoversDiff('check_weakening', ['.coveragerc'])).toBe(true);
    expect(checkCoversDiff('check_weakening', ['.github/workflows/ci.yml'])).toBe(true);
    expect(checkCoversDiff('check_weakening', ['.openlore/config.json'])).toBe(true);
    expect(checkCoversDiff('structural_diff', ['deploy/main.tf'])).toBe(true);
    expect(checkCoversDiff('structural_diff', ['infra/main.bicep'])).toBe(true);
    expect(checkCoversDiff('architecture', ['app/main.pyw'])).toBe(true);
    expect(checkCoversDiff('import_cycles', ['app/main.pyw'])).toBe(true);
    expect(checkCoversDiff('env_declarations', ['Containerfile'])).toBe(true);
    expect(checkCoversDiff('env_declarations', ['api.dockerfile'])).toBe(true);
    expect(checkCoversDiff('env_declarations', ['serverless.json'])).toBe(true);
    expect(checkCoversDiff('service_contract', ['.graphqlconfig'])).toBe(true);
    // Still out of scope: a prose file says nothing about an export or a call.
    expect(checkCoversDiff('public_surface', ['README.md'])).toBe(false);
    expect(checkCoversDiff('test_evidence', ['docs/guide.md'])).toBe(false);
  });
});
