import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { anchorOnlyFields, anchorOnlyState, anchorOnlyStateText } from './anchor-state.js';
import type { OpenLoreConfig } from '../../types/index.js';

const LOOKED = ['openspec', 'spec-kit', 'bmad', 'adr', 'markdown-requirements'];

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

async function repo(files: Record<string, string>, tracked = false): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openlore-anchor-state-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }
  if (tracked) {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });
  }
  return root;
}

const ADR = '# 1. Use one gateway\n\n## Status\n\nAccepted\n\n## Decision\n\nOne gateway.\n';

describe('anchorOnlyState', () => {
  it('no source: "no spec source found", with every source it looked for', async () => {
    const state = await anchorOnlyState(await repo({ 'README.md': '# Shop\n\nYou must install Node.\n' }, true), null);
    expect(state).toEqual({ reason: 'no-spec-source', found: [], lookedFor: LOOKED, notFullyRead: [], text: `no spec source found (looked for: ${LOOKED.join(', ')})` });
    expect(anchorOnlyFields(state)).toEqual({ reason: 'no-spec-source', lookedFor: LOOKED });
    expect(anchorOnlyStateText(state)).toBe(`${state.text}; code answers work in full`);
  });

  it('an ADR folder: found, and not assessed because it has no code anchors', async () => {
    const state = await anchorOnlyState(await repo({ 'docs/adr/0001-gateway.md': ADR }), null);
    expect(state.reason).toBe('source-has-no-code-anchors');
    expect(state.found).toEqual(['adr']);
    expect(state.text).toBe(`not assessed: source has no code anchors (found: adr; looked for: ${LOOKED.join(', ')})`);
    expect(anchorOnlyFields(state)).toEqual({ reason: 'source-has-no-code-anchors', lookedFor: LOOKED, specSources: { found: ['adr'], lookedFor: LOOKED } });
  });

  it('names every source present, in the fixed order', async () => {
    const root = await repo({
      'docs/reqs.md': 'The gateway MUST decline an expired card. The gateway SHOULD retry once. The page MUST show the reason.\n',
      'docs/decisions/0001-gateway.md': ADR,
      '_bmad/config.toml': '[core]\n',
      '_bmad-output/epic-a/epic-a.md': '# A\n\n## Requirements\n\n- **E01-REQ-01 — Invoice:** WHEN a month closes, the worker shall issue one invoice.\n',
      '.specify/memory/constitution.md': '# Constitution\n',
      'specs/001-a/spec.md': '# Feature Specification: A\n\n- **FR-001**: System MUST do A\n',
    }, true);
    expect((await anchorOnlyState(root, null)).found).toEqual(['spec-kit', 'bmad', 'adr', 'markdown-requirements']);
  });

  it('reads the ADR folders of `adrPaths`, and refuses one outside the repository by its index', async () => {
    const root = await repo({ 'architecture/records/0001-gateway.md': ADR });
    expect((await anchorOnlyState(root, null)).found).toEqual([]);
    const config = { adrPaths: ['architecture/records', '../outside'] } as unknown as OpenLoreConfig;
    const state = await anchorOnlyState(root, config);
    expect(state.found).toEqual(['adr']);
    expect(state.notFullyRead).toEqual(['adr']);
    expect(state.text).toBe(`not assessed: source has no code anchors (found: adr; looked for: ${LOOKED.join(', ')}; not fully read: adr)`);
    expect(state.text).not.toContain('outside');
  });

  it.skipIf(process.platform === 'win32')('a linked ADR file is not followed: the source is named as not fully read', async () => {
    const root = await repo({ 'docs/adr/.keep': '' });
    const outside = await repo({ 'secret.md': ADR });
    await symlink(join(outside, 'secret.md'), join(root, 'docs/adr/0001-linked.md'));
    const state = await anchorOnlyState(root, null);
    expect(state.notFullyRead).toEqual(['adr']);
    expect(state.text).toContain('not fully read: adr');
  });

  it('a folder that does not exist is no source, never a throw', async () => {
    const state = await anchorOnlyState(join(tmpdir(), 'openlore-anchor-state-absent-folder'), null);
    expect(state.reason).toBe('no-spec-source');
    expect(state.found).toEqual([]);
  });
});
