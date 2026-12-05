/**
 * The published-package table (change: make-stop-quiet-and-fast, task 2.2): the NEAREST manifest
 * above a file decides, and an undecidable file counts as published.
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPublished, manifestPublishes, type PublishedVerdict } from './published-package.js';

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ol-published-'));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

describe('manifestPublishes', () => {
  it('reads npm privacy from the manifest', () => {
    expect(manifestPublishes('package.json', '{"name":"a"}')).toBe(true);
    expect(manifestPublishes('package.json', '{"name":"a","private":true}')).toBe(false);
    expect(manifestPublishes('package.json', '{"name":"a","private":false}')).toBe(true);
  });

  it('treats an unparsable npm manifest as a package declaration it cannot clear', () => {
    expect(manifestPublishes('package.json', '{oops')).toBe(true);
  });

  it('needs a [project] table in pyproject.toml, and decides nothing without one', () => {
    expect(manifestPublishes('pyproject.toml', '[project]\nname = "a"\n')).toBe(true);
    expect(manifestPublishes('pyproject.toml', '[tool.ruff]\nline-length = 100\n')).toBeUndefined();
  });

  it('treats any setup.py and any go module as published', () => {
    expect(manifestPublishes('setup.py', 'from setuptools import setup\n')).toBe(true);
    expect(manifestPublishes('go.mod', 'module example.com/a\n\ngo 1.22\n')).toBe(true);
    expect(manifestPublishes('go.mod', 'go 1.22\n')).toBeUndefined();
  });

  it('reads the Rust opt-out, and only the literal false', () => {
    expect(manifestPublishes('Cargo.toml', '[package]\nname = "a"\n')).toBe(true);
    expect(manifestPublishes('Cargo.toml', '[package]\nname = "a"\npublish = false\n')).toBe(false);
    expect(manifestPublishes('Cargo.toml', '[package]\nname = "a"\npublish = ["reg"]\n')).toBe(true);
    expect(manifestPublishes('Cargo.toml', '[workspace]\nmembers = []\n')).toBeUndefined();
  });
});

describe('isPublished', () => {
  const verdict = async (files: Record<string, string>, file: string): Promise<PublishedVerdict> =>
    isPublished(await repo(files), file);

  it('a private application is not published', async () => {
    const v = await verdict({ 'package.json': '{"name":"app","private":true}' }, 'src/a.ts');
    expect(v.published).toBe(false);
    expect(v.manifest).toBe('package.json');
  });

  it('a published library is published', async () => {
    expect((await verdict({ 'package.json': '{"name":"lib"}' }, 'src/a.ts')).published).toBe(true);
  });

  it('a monorepo package decides for itself, not by its private root', async () => {
    const files = {
      'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}',
      'packages/lib/package.json': '{"name":"lib"}',
    };
    expect((await verdict(files, 'packages/lib/src/a.ts')).published).toBe(true);
    expect((await verdict(files, 'apps/web/src/a.ts')).published).toBe(false);
  });

  it('a package with no manifest OpenLore can read counts as published', async () => {
    const v = await verdict({ 'src/a.ts': 'export const a = 1;\n' }, 'src/a.ts');
    expect(v.published).toBe(true);
    expect(v.manifest).toBeUndefined();
    expect(v.reason).toContain('no manifest');
  });

  it('skips a pyproject.toml that declares no project and keeps looking upward', async () => {
    const files = {
      'package.json': '{"name":"root","private":true}',
      'py/pyproject.toml': '[tool.black]\nline-length = 100\n',
    };
    expect((await verdict(files, 'py/mod/a.py')).published).toBe(false);
  });

  it('decides a file at the root itself', async () => {
    expect((await verdict({ 'package.json': '{"name":"a","private":true}' }, 'index.ts')).published).toBe(false);
  });

  it('shares one cache across files in the same package', async () => {
    const root = await repo({ 'package.json': '{"name":"app","private":true}' });
    const cache = new Map<string, PublishedVerdict>();
    const a = await isPublished(root, 'src/a.ts', cache);
    const b = await isPublished(root, 'src/b.ts', cache);
    expect([a.published, b.published]).toEqual([false, false]);
    expect(cache.size).toBeGreaterThan(0);
  });
});
