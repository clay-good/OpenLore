import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { detectOpenSpecPackageVersion } from './package-versions.js';

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'openlore-package-version-'));
  roots.push(root);
  return root;
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function markerScript(marker: string): string {
  return `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); module.exports = { version: '9.9.9' };`;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('OpenSpec version discovery', () => {
  it.each([
    ['openspec', false, 'lib/bin/index.js', 'lib/package.json/index.js'],
    ['@fission-ai/openspec', false, 'build/x/entry.js', 'build/package.json.js'],
    ['openspec', true, 'tools/cli/main.js', 'tools/package.json.js'],
    ['@fission-ai/openspec', true, 'tools/cli/main.js', 'tools/package.json.js'],
  ] as const)('never executes %s (self-reference: %s, entry: %s, fallback: %s)', async (name, selfReference, entry, fallback) => {
    const root = fixture();
    const marker = join(root, 'executed');
    const pkg = selfReference ? root : join(root, 'node_modules', name);
    write(join(pkg, 'package.json'), JSON.stringify({
      name, version: '9.9.9',
      ...(selfReference ? { exports: { '.': `./${entry}` } } : { main: entry }),
    }));
    write(join(pkg, entry), markerScript(marker));
    write(join(pkg, fallback), markerScript(marker));

    const version = await detectOpenSpecPackageVersion(root);
    expect(existsSync(marker)).toBe(false);
    expect(version).not.toBe('9.9.9');
  });

  it('reads a real JSON manifest without loading the entry or a JavaScript sibling', async () => {
    const root = fixture();
    const marker = join(root, 'executed');
    const pkg = join(root, 'node_modules', '@fission-ai/openspec');
    write(join(pkg, 'package.json'), JSON.stringify({ name: '@fission-ai/openspec', version: '2.4.1', main: 'bin/cli.js' }));
    write(join(pkg, 'bin/cli.js'), markerScript(marker));
    write(join(pkg, 'package.json.js'), markerScript(marker));

    expect(await detectOpenSpecPackageVersion(root)).toBe('2.4.1');
    expect(existsSync(marker)).toBe(false);
  });

  it.each(['null', '{}', '{"version":42}', '{"version":""}', 'not JSON'])('skips invalid manifest data: %s', async text => {
    const root = fixture();
    write(join(root, 'package.json'), JSON.stringify({ name: '@fission-ai/openspec', exports: './tools/cli/main.js' }));
    write(join(root, 'tools/cli/main.js'), 'throw new Error("must not load entry");');
    write(join(root, 'tools/package.json'), text);

    expect(await detectOpenSpecPackageVersion(root)).not.toBe('9.9.9');
  });

  it('refuses a manifest symlink that escapes the candidate directory', async () => {
    const root = fixture();
    const outside = fixture();
    write(join(root, 'package.json'), JSON.stringify({ name: '@fission-ai/openspec', exports: './tools/cli/main.js' }));
    write(join(root, 'tools/cli/main.js'), 'module.exports = {};');
    write(join(outside, 'manifest.json'), '{"version":"9.9.9"}');
    symlinkSync(join(outside, 'manifest.json'), join(root, 'tools/package.json'));

    expect(await detectOpenSpecPackageVersion(root)).not.toBe('9.9.9');
  });
});
