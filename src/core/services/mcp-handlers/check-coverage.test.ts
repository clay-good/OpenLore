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
