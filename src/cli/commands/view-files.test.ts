import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectSpecMarkdown, createViewerSourceGate, readConfinedFile } from './view-files.js';

const roots: string[] = [];
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openlore-view-spec-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('collectSpecMarkdown', () => {
  it('skips symlinked files and directories instead of reading outside the spec root', async () => {
    const base = await tempRoot();
    const specs = join(base, 'specs');
    const outside = join(base, 'outside');
    await mkdir(specs);
    await mkdir(outside);
    await writeFile(join(specs, 'safe.md'), '# Safe');
    await writeFile(join(outside, 'secret.md'), '# Secret');
    await symlink(join(outside, 'secret.md'), join(specs, 'file-link.md'));
    await symlink(outside, join(specs, 'dir-link'));

    const result = await collectSpecMarkdown(specs);
    expect(result.content).toContain('# Safe');
    expect(result.content).not.toContain('# Secret');
    expect(result.truncated).toBe(false);
  });

  it('stops before the configured byte ceiling', async () => {
    const base = await tempRoot();
    const specs = join(base, 'specs');
    await mkdir(specs);
    await writeFile(join(specs, 'a.md'), '12345');
    await writeFile(join(specs, 'b.md'), '67890');

    const result = await collectSpecMarkdown(specs, { maxBytes: 8 });
    expect(result.content).toBe('12345');
    expect(result.bytes).toBeLessThanOrEqual(8);
    expect(result.truncated).toBe(true);
  });

  it('rejects a spec root reached through an escaping ancestor symlink', async () => {
    const base = await tempRoot();
    const repo = join(base, 'repo');
    const outside = join(base, 'outside');
    await mkdir(repo);
    await mkdir(join(outside, 'specs'), { recursive: true });
    await writeFile(join(outside, 'specs', 'secret.md'), '# Secret');
    await symlink(outside, join(repo, 'openspec'));

    const result = await collectSpecMarkdown(join(repo, 'openspec', 'specs'), {
      confinementRoot: repo,
    });
    expect(result.content).toBe('');
  });

  it('bounds direct confined reads and refuses a symlink target', async () => {
    const base = await tempRoot();
    const repo = join(base, 'repo');
    const outside = join(base, 'outside.md');
    await mkdir(repo);
    await writeFile(outside, '# Secret');
    await symlink(outside, join(repo, 'escape.md'));

    await expect(readConfinedFile(repo, join(repo, 'escape.md'), 100)).rejects.toThrow();
    await writeFile(join(repo, 'large.md'), '12345');
    await expect(readConfinedFile(repo, join(repo, 'large.md'), 4)).rejects.toThrow(/byte limit/);
  });
});

describe('createViewerSourceGate', () => {
  /** A project with one analyzed file, the viewer and daemon descriptors, and a graph. */
  async function project(graphPaths: string[] = ['src/a.ts']): Promise<{ root: string; graphPath: string; gate: (rel: string) => Promise<boolean> }> {
    const root = await mkdtemp(join(tmpdir(), 'openlore-view-gate-'));
    roots.push(root);
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, '.openlore', 'analysis'), { recursive: true });
    await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(root, '.env'), 'SECRET=1\n');
    await writeFile(join(root, '.openlore', 'view.json'), '{"token":"t"}');
    await writeFile(join(root, '.openlore', 'serve.json'), '{"token":"t"}');
    const graphPath = join(root, '.openlore', 'analysis', 'dependency-graph.json');
    await writeFile(graphPath, JSON.stringify({ nodes: graphPaths.map(path => ({ id: path, file: { path } })) }));
    const allowed = createViewerSourceGate(root, graphPath);
    return { root, graphPath, gate: rel => allowed(join(root, rel)) };
  }

  it('allows a file the graph lists', async () => {
    const { gate } = await project();
    expect(await gate('src/a.ts')).toBe(true);
  });

  it('refuses the descriptors that hold the session tokens, and any file the graph does not list', async () => {
    const { gate } = await project();
    expect(await gate('.openlore/view.json')).toBe(false);
    expect(await gate('.openlore/serve.json')).toBe(false);
    expect(await gate('.env')).toBe(false);
    expect(await gate('src/missing.ts')).toBe(false);
  });

  it('refuses a state file even when the graph lists it, under any spelling or through a link', async () => {
    const { root, gate } = await project(['.openlore/view.json', '.OPENLORE/view.json', 'state/view.json', 'src/a.ts']);
    expect(await gate('.openlore/view.json')).toBe(false);
    // Opens the same file on a case-insensitive file system; does not exist on others.
    expect(await gate('.OPENLORE/view.json')).toBe(false);
    if (process.platform !== 'win32') {
      await symlink(join(root, '.openlore'), join(root, 'state'));
      expect(await gate('state/view.json')).toBe(false);
    }
    expect(await gate('src/a.ts')).toBe(true);
  });

  it('refuses everything when the graph is missing or unreadable, and sees a rewritten graph', async () => {
    const { root, graphPath, gate } = await project();
    await writeFile(join(root, 'src', 'b.ts'), 'export const b = 1;\n');
    expect(await gate('src/b.ts')).toBe(false);
    await writeFile(graphPath, JSON.stringify({ nodes: [{ id: 'b', file: { path: 'src/b.ts' } }, { id: 'x' }, null] }));
    expect(await gate('src/b.ts')).toBe(true);
    expect(await gate('src/a.ts')).toBe(false);
    await writeFile(graphPath, 'not json');
    expect(await gate('src/b.ts')).toBe(false);
    await rm(graphPath);
    expect(await gate('src/b.ts')).toBe(false);
  });
});
