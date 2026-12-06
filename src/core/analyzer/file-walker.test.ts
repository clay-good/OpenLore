/**
 * Tests for FileWalker service
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, writeFile, rm, chmod, readFile, symlink, rename, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { FileWalker, walkDirectory, normalizeRepositoryKey } from './file-walker.js';

const execFileAsync = promisify(execFile);

describe('FileWalker', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `openlore-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  describe('basic file discovery', () => {
    it('should find files in root directory', async () => {
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await writeFile(join(testDir, 'utils.ts'), 'export const y = 2;');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(2);
      expect(result.summary.totalFiles).toBe(2);
    });

    it('should find files in subdirectories', async () => {
      await mkdir(join(testDir, 'src'));
      await writeFile(join(testDir, 'src', 'main.ts'), 'console.log("hi");');
      await writeFile(join(testDir, 'README.md'), '# Test');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(2);
      expect(result.files.map((f) => f.path)).toContain('src/main.ts');
      expect(result.files.map((f) => f.path)).toContain('README.md');
    });

    it.skipIf(process.platform === 'win32')('preserves a literal POSIX backslash without colliding with a directory separator', async () => {
      await mkdir(join(testDir, 'src', 'a'), { recursive: true });
      await writeFile(join(testDir, 'src', 'a\\b.ts'), 'export const literal = 1;');
      await writeFile(join(testDir, 'src', 'a', 'b.ts'), 'export const nested = 2;');

      const result = await walkDirectory(testDir);

      expect(result.files.map(file => file.path).sort()).toEqual(['src/a/b.ts', 'src/a\\b.ts']);
    });

    it('should collect correct file metadata', async () => {
      await writeFile(join(testDir, 'app.ts'), 'const x = 1;\nconst y = 2;\nconst z = 3;');

      const result = await walkDirectory(testDir);

      const file = result.files.find((f) => f.name === 'app.ts');
      expect(file).toBeDefined();
      expect(file!.path).toBe('app.ts');
      expect(file!.extension).toBe('.ts');
      expect(file!.lines).toBe(3);
      expect(file!.depth).toBe(0);
      expect(file!.directory).toBe('');
    });

    it('should track directory depth correctly', async () => {
      await mkdir(join(testDir, 'a', 'b', 'c'), { recursive: true });
      await writeFile(join(testDir, 'root.ts'), '');
      await writeFile(join(testDir, 'a', 'level1.ts'), '');
      await writeFile(join(testDir, 'a', 'b', 'level2.ts'), '');
      await writeFile(join(testDir, 'a', 'b', 'c', 'level3.ts'), '');

      const result = await walkDirectory(testDir);

      const depths = result.files.reduce(
        (acc, f) => {
          acc[f.name] = f.depth;
          return acc;
        },
        {} as Record<string, number>
      );

      expect(depths['root.ts']).toBe(0);
      expect(depths['level1.ts']).toBe(1);
      expect(depths['level2.ts']).toBe(2);
      expect(depths['level3.ts']).toBe(3);
    });
  });

  describe('directory filtering', () => {
    it('should skip node_modules directory', async () => {
      await mkdir(join(testDir, 'node_modules', 'lodash'), { recursive: true });
      await writeFile(join(testDir, 'node_modules', 'lodash', 'index.js'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('app.ts');
      expect(result.summary.skippedReasons['directory:node_modules']).toBeGreaterThan(0);
    });

    it('should skip .git directory', async () => {
      await mkdir(join(testDir, '.git', 'objects'), { recursive: true });
      await writeFile(join(testDir, '.git', 'config'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('app.ts');
    });

    it('should skip dist and build directories', async () => {
      await mkdir(join(testDir, 'dist'));
      await mkdir(join(testDir, 'build'));
      await writeFile(join(testDir, 'dist', 'bundle.js'), '');
      await writeFile(join(testDir, 'build', 'output.js'), '');
      await writeFile(join(testDir, 'src.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('src.ts');
    });

    it('should skip .openlore and openspec directories', async () => {
      await mkdir(join(testDir, '.openlore'));
      await mkdir(join(testDir, 'openspec', 'specs'), { recursive: true });
      await writeFile(join(testDir, '.openlore', 'config.json'), '{}');
      await writeFile(join(testDir, 'openspec', 'specs', 'auth.md'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('app.ts');
    });

    it('should skip __pycache__ and .pytest_cache', async () => {
      await mkdir(join(testDir, '__pycache__'));
      await mkdir(join(testDir, '.pytest_cache'));
      await writeFile(join(testDir, '__pycache__', 'module.pyc'), '');
      await writeFile(join(testDir, 'app.py'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('app.py');
    });
  });

  describe('file filtering', () => {
    it('should skip lock files', async () => {
      await writeFile(join(testDir, 'package-lock.json'), '{}');
      await writeFile(join(testDir, 'pnpm-lock.yaml'), '');
      await writeFile(join(testDir, 'yarn.lock'), '');
      await writeFile(join(testDir, 'package.json'), '{}');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('package.json');
    });

    it('should skip binary and image files', async () => {
      await writeFile(join(testDir, 'logo.png'), '');
      await writeFile(join(testDir, 'icon.svg'), '');
      await writeFile(join(testDir, 'font.woff2'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('app.ts');
    });

    it('should skip compiled files', async () => {
      await writeFile(join(testDir, 'module.pyc'), '');
      await writeFile(join(testDir, 'lib.so'), '');
      await writeFile(join(testDir, 'app.exe'), '');
      await writeFile(join(testDir, 'main.py'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('main.py');
    });

    // Issue #504: vector stores and datasets filled the fingerprint byte budget.
    it('should skip binary data stores and model weights', async () => {
      for (const name of ['t.parquet', 'a.arrow', 'x.npy', 'm.pkl', 'w.safetensors', 'db.sqlite', 'model.onnx']) {
        await writeFile(join(testDir, name), '');
      }
      await mkdir(join(testDir, 'vectors.lance', '_versions'), { recursive: true });
      await writeFile(join(testDir, 'vectors.lance', '_versions', '1.manifest'), '');
      await writeFile(join(testDir, 'app.py'), '');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.name)).toEqual(['app.py']);
    });

    it('lets includePatterns force a skipped data file back in', async () => {
      await writeFile(join(testDir, 'fixture.parquet'), '');
      await writeFile(join(testDir, 'app.py'), '');

      const result = await walkDirectory(testDir, { includePatterns: ['*.parquet'] });

      expect(result.files.map(f => f.name).sort()).toEqual(['app.py', 'fixture.parquet']);
    });

    it('should skip minified files', async () => {
      await writeFile(join(testDir, 'bundle.min.js'), '');
      await writeFile(join(testDir, 'styles.min.css'), '');
      await writeFile(join(testDir, 'app.js'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('app.js');
    });

    it('should skip source maps', async () => {
      await writeFile(join(testDir, 'bundle.js.map'), '');
      await writeFile(join(testDir, 'bundle.js'), '');

      const result = await walkDirectory(testDir);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].name).toBe('bundle.js');
    });
  });

  describe('entry point detection', () => {
    it('should detect index files as entry points', async () => {
      await writeFile(join(testDir, 'index.ts'), '');
      await writeFile(join(testDir, 'utils.ts'), '');

      const result = await walkDirectory(testDir);

      const indexFile = result.files.find((f) => f.name === 'index.ts');
      const utilsFile = result.files.find((f) => f.name === 'utils.ts');

      expect(indexFile!.isEntryPoint).toBe(true);
      expect(utilsFile!.isEntryPoint).toBe(false);
    });

    it('should detect main, app, server as entry points', async () => {
      await writeFile(join(testDir, 'main.ts'), '');
      await writeFile(join(testDir, 'app.js'), '');
      await writeFile(join(testDir, 'server.py'), '');
      await writeFile(join(testDir, 'helper.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files.find((f) => f.name === 'main.ts')!.isEntryPoint).toBe(true);
      expect(result.files.find((f) => f.name === 'app.js')!.isEntryPoint).toBe(true);
      expect(result.files.find((f) => f.name === 'server.py')!.isEntryPoint).toBe(true);
      expect(result.files.find((f) => f.name === 'helper.ts')!.isEntryPoint).toBe(false);
    });

    it('should detect shebang files as entry points', async () => {
      await writeFile(join(testDir, 'script.sh'), '#!/bin/bash\necho "hello"');
      await writeFile(join(testDir, 'normal.sh'), 'echo "hello"');

      const result = await walkDirectory(testDir);

      expect(result.files.find((f) => f.name === 'script.sh')!.isEntryPoint).toBe(true);
      expect(result.files.find((f) => f.name === 'normal.sh')!.isEntryPoint).toBe(false);
    });
  });

  describe('test file detection', () => {
    it('should detect test files by name pattern', async () => {
      await writeFile(join(testDir, 'app.test.ts'), '');
      await writeFile(join(testDir, 'app.spec.ts'), '');
      await writeFile(join(testDir, 'app_test.py'), '');
      await writeFile(join(testDir, 'test_app.py'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files.find((f) => f.name === 'app.test.ts')!.isTest).toBe(true);
      expect(result.files.find((f) => f.name === 'app.spec.ts')!.isTest).toBe(true);
      expect(result.files.find((f) => f.name === 'app_test.py')!.isTest).toBe(true);
      expect(result.files.find((f) => f.name === 'test_app.py')!.isTest).toBe(true);
      expect(result.files.find((f) => f.name === 'app.ts')!.isTest).toBe(false);
    });

    it('should detect test files by directory', async () => {
      await mkdir(join(testDir, 'test'));
      await mkdir(join(testDir, '__tests__'));
      await writeFile(join(testDir, 'test', 'helper.ts'), '');
      await writeFile(join(testDir, '__tests__', 'app.ts'), '');
      await writeFile(join(testDir, 'src.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files.find((f) => f.path === 'test/helper.ts')!.isTest).toBe(true);
      expect(result.files.find((f) => f.path === '__tests__/app.ts')!.isTest).toBe(true);
      expect(result.files.find((f) => f.name === 'src.ts')!.isTest).toBe(false);
    });
  });

  describe('config file detection', () => {
    it('should detect configuration files', async () => {
      await writeFile(join(testDir, 'package.json'), '{}');
      await writeFile(join(testDir, 'tsconfig.json'), '{}');
      await writeFile(join(testDir, '.eslintrc.js'), '');
      await writeFile(join(testDir, 'vite.config.ts'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files.find((f) => f.name === 'package.json')!.isConfig).toBe(true);
      expect(result.files.find((f) => f.name === 'tsconfig.json')!.isConfig).toBe(true);
      expect(result.files.find((f) => f.name === '.eslintrc.js')!.isConfig).toBe(true);
      expect(result.files.find((f) => f.name === 'vite.config.ts')!.isConfig).toBe(true);
      expect(result.files.find((f) => f.name === 'app.ts')!.isConfig).toBe(false);
    });
  });

  describe('generated file detection', () => {
    it('should detect generated files', async () => {
      await writeFile(join(testDir, 'types.d.ts'), '');
      await writeFile(join(testDir, 'api.generated.ts'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files.find((f) => f.name === 'types.d.ts')!.isGenerated).toBe(true);
      expect(result.files.find((f) => f.name === 'api.generated.ts')!.isGenerated).toBe(true);
      expect(result.files.find((f) => f.name === 'app.ts')!.isGenerated).toBe(false);
    });
  });

  describe('gitignore support', () => {
    it('should respect .gitignore patterns', async () => {
      await writeFile(join(testDir, '.gitignore'), 'ignored/\n*.log');
      await mkdir(join(testDir, 'ignored'));
      await writeFile(join(testDir, 'ignored', 'secret.ts'), '');
      await writeFile(join(testDir, 'debug.log'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.files.map((f) => f.name)).not.toContain('secret.ts');
      expect(result.files.map((f) => f.name)).not.toContain('debug.log');
      expect(result.files.map((f) => f.name)).toContain('app.ts');
    });
  });

  describe('options', () => {
    it('should respect maxFiles limit', async () => {
      for (let i = 0; i < 20; i++) {
        await writeFile(join(testDir, `file${i}.ts`), '');
      }

      const result = await walkDirectory(testDir, { maxFiles: 5 });

      expect(result.files).toHaveLength(5);
    });

    it('should respect exclude patterns', async () => {
      await mkdir(join(testDir, 'legacy'));
      await writeFile(join(testDir, 'legacy', 'old.ts'), '');
      await writeFile(join(testDir, 'new.ts'), '');

      const result = await walkDirectory(testDir, {
        excludePatterns: ['legacy'],
      });

      expect(result.files.map((f) => f.name)).not.toContain('old.ts');
      expect(result.files.map((f) => f.name)).toContain('new.ts');
    });

    it('should call progress callback', async () => {
      await writeFile(join(testDir, 'app.ts'), '');

      const progressCalls: number[] = [];
      await walkDirectory(testDir, {
        onProgress: (progress) => {
          progressCalls.push(progress.directoriesScanned);
        },
      });

      expect(progressCalls.length).toBeGreaterThan(0);
    });

    it('should support cancellation via AbortController', async () => {
      // Create nested directories to ensure multiple walkDirectory calls
      await mkdir(join(testDir, 'a'));
      await mkdir(join(testDir, 'b'));
      await mkdir(join(testDir, 'c'));
      for (let i = 0; i < 10; i++) {
        await writeFile(join(testDir, 'a', `file${i}.ts`), '');
        await writeFile(join(testDir, 'b', `file${i}.ts`), '');
        await writeFile(join(testDir, 'c', `file${i}.ts`), '');
      }

      const controller = new AbortController();

      const result = await walkDirectory(testDir, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (progress.filesFound >= 5) {
            controller.abort();
          }
        },
      });

      // Should have stopped before processing all 30 files
      expect(result.files.length).toBeLessThan(30);
    });
  });

  describe('summary statistics', () => {
    it('should count files by extension', async () => {
      await writeFile(join(testDir, 'app.ts'), '');
      await writeFile(join(testDir, 'utils.ts'), '');
      await writeFile(join(testDir, 'style.css'), '');
      await writeFile(join(testDir, 'readme.md'), '');

      const result = await walkDirectory(testDir);

      expect(result.summary.byExtension['.ts']).toBe(2);
      expect(result.summary.byExtension['.css']).toBe(1);
      expect(result.summary.byExtension['.md']).toBe(1);
    });

    it('should count files by directory', async () => {
      await mkdir(join(testDir, 'src'));
      await mkdir(join(testDir, 'lib'));
      await writeFile(join(testDir, 'src', 'a.ts'), '');
      await writeFile(join(testDir, 'src', 'b.ts'), '');
      await writeFile(join(testDir, 'lib', 'c.ts'), '');
      await writeFile(join(testDir, 'root.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.summary.byDirectory['src']).toBe(2);
      expect(result.summary.byDirectory['lib']).toBe(1);
      expect(result.summary.byDirectory['(root)']).toBe(1);
    });

    it('counts a directory named __proto__ as an ordinary key without polluting Object.prototype', async () => {
      // The directory/extension counters are keyed by repository-derived names. A directory
      // literally named `__proto__` (or `constructor`) must be counted as a plain key and must
      // never reach `Object.prototype` — the counters are Maps materialized to plain objects.
      await mkdir(join(testDir, '__proto__'));
      await writeFile(join(testDir, '__proto__', 'a.ts'), '');
      await writeFile(join(testDir, '__proto__', 'b.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.summary.byDirectory['__proto__']).toBe(2);
      // No global prototype pollution occurred.
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.prototype).not.toHaveProperty('a.ts');
    });

    it('should track skipped files', async () => {
      await mkdir(join(testDir, 'node_modules'));
      await writeFile(join(testDir, 'node_modules', 'pkg.js'), '');
      await writeFile(join(testDir, 'app.min.js'), '');
      await writeFile(join(testDir, 'app.ts'), '');

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedCount).toBeGreaterThan(0);
    });
  });

  describe('binary content guard', () => {
    it('skips a binary file with a source extension, with a receipt', async () => {
      // An MPEG-TS video segment is named `.ts`: sync byte 0x47 every 188 bytes, and NULs.
      const segment = Buffer.alloc(188 * 50);
      for (let i = 0; i < segment.length; i += 188) segment[i] = 0x47;
      await writeFile(join(testDir, 'segment000.ts'), segment);
      await writeFile(join(testDir, 'app.ts'), 'export const a = 1;\n');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toEqual(['app.ts']);
      expect(result.summary.skippedReasons['binary']).toBe(1);
    });

    it('keeps a text file whose NUL appears only past the probe window', async () => {
      await writeFile(join(testDir, 'late.ts'), `${'// x\n'.repeat(2000)}\u0000`);
      const result = await walkDirectory(testDir);
      expect(result.files.map(f => f.path)).toEqual(['late.ts']);
    });
  });

  describe('large file size guard', () => {
    it('returns lines=-1 for files larger than 10 MB', async () => {
      // Create a file just above the 10 MB threshold by writing 10 MB + 1 byte
      const largePath = join(testDir, 'large.ts');
      const chunk = Buffer.alloc(1024 * 1024, 'x'); // 1 MB
      const handle = await import('node:fs/promises').then(m => m.open(largePath, 'w'));
      for (let i = 0; i < 11; i++) await handle.write(chunk);
      await handle.close();

      const result = await walkDirectory(testDir);
      const largeMeta = result.files.find(f => f.path === 'large.ts');
      expect(largeMeta).toBeDefined();
      expect(largeMeta!.lines).toBe(-1);
    });

    it('returns a positive line count for normal-sized files', async () => {
      await writeFile(join(testDir, 'small.ts'), 'const a = 1;\nconst b = 2;\n');
      const result = await walkDirectory(testDir);
      const meta = result.files.find(f => f.path === 'small.ts');
      expect(meta).toBeDefined();
      expect(meta!.lines).toBeGreaterThan(0);
    });
  });

  // ── committed source in a folder the walk skips by name (change: index-committed-build-sources)
  describe('tracked source in an ambiguous folder', () => {
    const git = async (dir: string, ...args: string[]): Promise<void> => {
      await execFileAsync('git', args, { cwd: dir });
    };
    const initRepo = async (dir: string): Promise<void> => {
      await git(dir, 'init', '-b', 'main');
      await git(dir, 'config', 'user.email', 'test@test.com');
      await git(dir, 'config', 'user.name', 'Test User');
      await git(dir, 'config', 'commit.gpgSign', 'false');
    };

    /** repository B's shape: tracked source under `pkg/build`, untracked output beside it. */
    const layout = async (dir: string): Promise<void> => {
      await initRepo(dir);
      await mkdir(join(dir, 'pkg', 'build'), { recursive: true });
      await mkdir(join(dir, 'src'), { recursive: true });
      await writeFile(join(dir, 'src', 'main.ts'), 'export const main = 1;');
      await writeFile(join(dir, 'pkg', 'build', 'http.ts'), 'export function httpGet() { return 1; }');
      await writeFile(join(dir, 'pkg', 'build', 'out.js'), 'module.exports = {};');
      await git(dir, 'add', 'src/main.ts', 'pkg/build/http.ts');
      await git(dir, 'commit', '-m', 'initial');
    };

    it('indexes the tracked source and leaves the untracked output out', async () => {
      await layout(testDir);

      const result = await walkDirectory(testDir);
      const paths = result.files.map(f => f.path);

      expect(paths).toContain('pkg/build/http.ts');
      expect(paths).not.toContain('pkg/build/out.js');
      expect(result.summary.skippedReasons.untracked).toBe(1);
      expect(result.summary.trackedListingUnavailable).toBeUndefined();
    });

    it('indexes a force-added file that .gitignore matches', async () => {
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\n');
      await writeFile(join(testDir, 'build', 'shim.ts'), 'export function shim() { return 1; }');
      await git(testDir, 'add', '-f', 'build/shim.ts');
      await git(testDir, 'commit', '-m', 'force-added');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('build/shim.ts');
    });

    it('keeps a dependency folder out even when git tracks source in it', async () => {
      await initRepo(testDir);
      await mkdir(join(testDir, 'node_modules', 'dep'), { recursive: true });
      await writeFile(join(testDir, 'node_modules', 'dep', 'index.ts'), 'export const dep = 1;');
      await git(testDir, 'add', '-f', 'node_modules/dep/index.ts');
      await git(testDir, 'commit', '-m', 'vendored');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('node_modules/dep/index.ts');
      // Not NAMED in the disclosure: a committed dependency tree is another project's source, so
      // naming it would answer a colliding symbol with `vendor/...:42` and advise the operator to
      // index their vendored dependencies. A Go repository that commits `vendor/` would otherwise
      // fill the whole artifact with them.
      expect(result.summary.skippedTrackedSource?.files).toEqual([]);
      // Counted, though. Dropped outright, a repository that commits one wrote no artifact at all
      // and every not-found answer in it read as a whole index.
      expect(result.summary.skippedTrackedSource?.dependencyTreeNotNamed).toBe(1);
    });

    it('honours excludePatterns over the git file list', async () => {
      await layout(testDir);

      const result = await walkDirectory(testDir, { excludePatterns: ['pkg/build/**'] });

      expect(result.files.map(f => f.path).filter(p => p.startsWith('pkg/build'))).toEqual([]);
      expect(result.summary.skippedTrackedSource?.files).toEqual([
        { path: 'pkg/build/http.ts', reason: 'pattern' },
      ]);
    });

    it('names a tracked source file skipped as binary', async () => {
      await initRepo(testDir);
      await writeFile(join(testDir, 'weird.ts'), Buffer.from('export const a = 1;\0rest'));
      await git(testDir, 'add', '-f', 'weird.ts');
      await git(testDir, 'commit', '-m', 'nul byte');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('weird.ts');
      expect(result.summary.skippedTrackedSource?.files).toEqual([
        { path: 'weird.ts', reason: 'binary' },
      ]);
    });

    it('does not name a tracked BINARY with no extension', async () => {
      // `bin/` is an ambiguous name, so a committed `gradlew` or a compiled `bin/tool` is now
      // reachable by the disclosure. Naming it as skipped SOURCE sends an agent to read a
      // machine-code blob for a declaration. The existing binary test uses `weird.ts`, which has
      // an extension, so the guard that stops this was never exercised: removing it was green.
      await initRepo(testDir);
      await mkdir(join(testDir, 'bin'), { recursive: true });
      await writeFile(join(testDir, 'bin', 'keep.ts'), 'export const k = 1;');
      await writeFile(join(testDir, 'bin', 'tool'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a committed binary with no extension');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('bin/keep.ts');
      expect(result.summary.skippedTrackedSource?.files ?? [])
        .not.toContainEqual({ path: 'bin/tool', reason: 'binary' });
    });

    it('still applies the file cap and `filePolicies` inside a folder git opened', async () => {
      // The requirement says the `.gitignore` lift is the ONLY layer this change removes: "the
      // file cap SHALL still apply". Neither the cap nor a `filePolicies` rule had a test inside
      // an opened folder, so a future `trackedAdmitted` early return could lift them unnoticed.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\n');
      for (const n of ['a', 'b', 'c']) {
        await writeFile(join(testDir, 'build', `${n}.ts`), `export const ${n} = 1;`);
      }
      await git(testDir, 'add', '-A');
      await git(testDir, 'add', '-f', 'build');
      await git(testDir, 'commit', '-m', 'three force-added files in a gitignored build folder');

      const capped = await walkDirectory(testDir, { maxFiles: 2 });
      expect(capped.files.length).toBe(2);
      expect(capped.summary.truncated).toBeTruthy();

      const policied = await walkDirectory(testDir, {
        filePolicies: {
          rules: [{
            id: 'no-build', pattern: 'build/**', lanes: { index: 'exclude' },
            reason: 'output',
          }],
        },
      });
      expect(policied.files.map(f => f.path)).not.toContain('build/a.ts');
      expect(policied.summary.skippedTrackedSource?.files ?? [])
        .toContainEqual({ path: 'build/a.ts', reason: 'file-policy' });
    });

    it('names a committed file the generator signed with a MINIFIED name', async () => {
      // Half the signal was unnameable. `.min.js` is in `SKIP_EXTENSIONS`, so the source-path
      // screen in the recorder dropped it: `out/bundle.js` beside a committed map was named and
      // `out/vendor.min.js` could be named by nothing — one signal, two outcomes, and a hole in
      // "a committed file the walk refused is nameable". The map itself is still never named: it
      // is the signal, not a file an agent asks about.
      await initRepo(testDir);
      await mkdir(join(testDir, 'out'), { recursive: true });
      await writeFile(join(testDir, 'out', 'hand.ts'), 'export const h = 1;');
      await writeFile(join(testDir, 'out', 'vendor.min.js'), 'function minifiedThing(){return 1}');
      await writeFile(join(testDir, 'out', 'bundle.js'), 'function bundledThing(){return 1}');
      await writeFile(join(testDir, 'out', 'bundle.js.map'), '{"version":3}');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'both halves of the generator signal');

      const result = await walkDirectory(testDir);
      const named = result.summary.skippedTrackedSource?.files ?? [];

      expect(result.files.map(f => f.path)).toContain('out/hand.ts');
      // `generated`, not `generator-signal`: for this file a built-in rule really does match its
      // own name, which is what that sentence says. The other half has no rule matching it — the
      // cause is the map tracked beside it — and says so.
      expect(named).toContainEqual({ path: 'out/vendor.min.js', reason: 'generated' });
      expect(named).toContainEqual({ path: 'out/bundle.js', reason: 'generator-signal' });
      expect(named.map(f => f.path)).not.toContain('out/bundle.js.map');
    });

    it('does not open an ambiguous folder that holds only generated tracked files', async () => {
      await initRepo(testDir);
      await mkdir(join(testDir, 'out'), { recursive: true });
      // A lock file and a minified bundle: tracked, but files the walk never indexes anywhere.
      await writeFile(join(testDir, 'out', 'yarn.lock'), 'lockfile\n');
      await writeFile(join(testDir, 'out', 'app.min.js'), 'var a=1;\n');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'generated only');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toEqual(['index.ts']);
      expect(result.summary.skippedReasons['directory:out']).toBe(1);
      // Naming is NOT opening. The folder stays shut, because nothing in it is source the walk
      // would index. The bundle is still named, because a declaration can be read out of one and
      // a committed minified file an agent asks about must be nameable somewhere — the lock file
      // is not, because no declaration lives in it.
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'out/app.min.js', reason: 'directory:out' }]);
    });

    it('names a committed bundle under a folder it does NOT open, too', async () => {
      // One predicate, two lanes. The per-file call inside an opened folder got the bundle rule
      // and the pruned-subtree scan kept filtering its array with the index rule, so
      // `out/vendor.min.js` in an opened folder was named while the same file under a pruned
      // `dist/` or one level deeper was named by nothing: the same generator signal with two
      // outcomes, which is the hole the rule was added to close. `dist/` committing minified
      // bundles is the most common shape there is.
      await initRepo(testDir);
      await mkdir(join(testDir, 'dist'), { recursive: true });
      await mkdir(join(testDir, 'build', 'sub'), { recursive: true });
      await writeFile(join(testDir, 'build', 'keep.ts'), 'export const k = 1;');
      await writeFile(join(testDir, 'build', 'sub', 'vendor.min.js'), 'function minifiedThing(){return 1}');
      await writeFile(join(testDir, 'dist', 'vendor.min.js'), 'function distThing(){return 1}');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'committed bundles outside an opened folder');

      const result = await walkDirectory(testDir);
      const named = (result.summary.skippedTrackedSource?.files ?? []).map(f => f.path);

      expect(result.files.map(f => f.path)).toContain('build/keep.ts');
      expect(named).toContain('dist/vendor.min.js');
      expect(named).toContain('build/sub/vendor.min.js');
    });

    it('names a tracked file whose folder git and the disk spell with different case', async () => {
      // `normalizeRepositoryKey` normalizes Unicode form, never case. On a case-insensitive
      // filesystem the index may hold `Build/hand.ts` while the disk spells the folder `build`,
      // with `git status` clean — git sees the file as present. The disk name is what prunes the
      // folder and what the subtree prefix is built from, so the exact scan named nothing and a
      // committed source file was in NEITHER lane: not indexed, not recorded, no count.
      await initRepo(testDir);
      await mkdir(join(testDir, 'Build'), { recursive: true });
      await writeFile(join(testDir, 'Build', 'hand.ts'), 'export function caseOnlyHidden() { return 1; }');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a folder git spells with a capital');
      // The case-only rename git does not see. On a case-SENSITIVE filesystem this makes a second
      // directory instead, and the shape cannot arise there at all.
      await rename(join(testDir, 'Build'), join(testDir, '_t'));
      await rename(join(testDir, '_t'), join(testDir, 'build'));
      const caseInsensitive = await stat(join(testDir, 'Build')).then(() => true, () => false);
      if (!caseInsensitive) return;

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('Build/hand.ts');
      // Its own reason. `directory:build` offers an include, and `--include Build/hand.ts` — the
      // path this record names — matches no files, because the pattern is tested against the path
      // the walk built from the DISK. Proven: that run printed `Include pattern(s) matched no
      // files` while `--include build/hand.ts` indexed it.
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'Build/hand.ts', reason: 'case-differs-on-disk' }]);
    });

    it('names a tracked file whose own name git and the disk spell with different case', async () => {
      // The same difference one level down, and with no lane of its own: the folder is OPENED, so
      // the pruned-subtree retry never scans it, and the walk's key comes from the disk
      // (`build/hand.ts`) while git tracks `build/Hand.ts`. The tracked lookup misses, so the
      // `.gitignore` line is not lifted (not indexed) and the record is refused at the same
      // check: a bare "no such symbol" on this change's own headline shape.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\n');
      await writeFile(join(testDir, 'build', 'Hand.ts'), 'export function caseOnlyBasename() { return 1; }');
      await writeFile(join(testDir, 'build', 'keep.ts'), 'export const k = 1;');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-f', 'build/Hand.ts', 'build/keep.ts');
      await git(testDir, 'add', '.gitignore', 'index.ts');
      await git(testDir, 'commit', '-m', 'a file git spells with a capital');
      await rename(join(testDir, 'build', 'Hand.ts'), join(testDir, 'build', '_t'));
      await rename(join(testDir, 'build', '_t'), join(testDir, 'build', 'hand.ts'));
      const caseInsensitive = await stat(join(testDir, 'build', 'Hand.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;

      const result = await walkDirectory(testDir);

      // The folder is opened — its other tracked file is indexed — and this one still is not.
      expect(result.files.map(f => f.path)).toContain('build/keep.ts');
      expect(result.files.map(f => f.path)).not.toContain('build/Hand.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'build/Hand.ts', reason: 'case-differs-on-disk' }]);
    });

    it('says nothing about a path git holds twice whose content is indexed', async () => {
      // Same blob under both spellings: the bytes are in the index under the other name and the
      // symbol is in the graph, so "a source file git tracks that the index does not hold" would
      // be false of it — and because the artifact persists, that sentence would ride on every
      // not-found answer in the repository.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'hand.ts'), 'export function foldTwin() { return 1; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'one spelling');
      const caseInsensitive = await stat(join(testDir, 'src', 'HAND.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      const { stdout } = await execFileAsync('git', ['hash-object', '-w', 'src/hand.ts'], { cwd: testDir });
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${stdout.trim()},src/Hand.ts`);
      await git(testDir, 'commit', '-m', 'the same file under two names');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('src/hand.ts');
      expect(result.summary.skippedTrackedSource).toBeUndefined();
    });

    it('says nothing when the one file on disk holds the other spelling\'s bytes', async () => {
      // The comparison must be against the bytes the walk READ, not against the sibling's index
      // entry. Index-to-index named the wrong path whenever the work tree held the other
      // spelling's content: the answer said a file was missing whose content was in the graph,
      // and sent the agent to `git show` for bytes it already had.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function alphaUpper() { return 1; }');
      await git(testDir, 'add', '-A');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      await writeFile(join(testDir, 'other.tmp'), 'export function betaLower() { return 2; }');
      const { stdout } = await execFileAsync('git', ['hash-object', '-w', 'other.tmp'], { cwd: testDir });
      await rm(join(testDir, 'other.tmp'));
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${stdout.trim()},src/thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');
      // The one dirent now holds the LOWER spelling's bytes, which is what the walk indexes.
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function betaLower() { return 2; }');

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource).toBeUndefined();
    });

    it('does not read a committed link text as the bytes on disk', async () => {
      // A `120000` entry's blob is the LINK TEXT, not the bytes a reader gets. Taken as the work
      // tree's content it matched the other spelling's committed blob exactly when that blob was
      // the link text, and the one real gap — a committed file whose content is in nothing the
      // walk can open — was passed over as settled.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'impl.ts'), 'export function linkedThing() { return 1; }');
      await symlink('impl.ts', join(testDir, 'src', 'thing.ts'));
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a tracked symlink');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      // The other spelling's committed content is the link text itself, which is what the entry
      // of the symlink holds: index-to-index, the two are the same blob.
      await writeFile(join(testDir, 'other.tmp'), 'impl.ts');
      const text = (await execFileAsync('git', ['hash-object', '-w', 'other.tmp'], { cwd: testDir })).stdout.trim();
      await rm(join(testDir, 'other.tmp'));
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${text},src/Thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/Thing.ts', reason: 'case-collides-in-index' }]);
    });

    it('names the other spelling when the one file on disk was itself skipped', async () => {
      // Nothing indexed for the fold key was read as no pair at all, so the tracked spelling was
      // in neither lane: its content is in no file the walk opened, and the only sentence the
      // agent got named the other path with a remedy that never surfaces this one.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'thing.ts'), 'export function onlyInLower() { return 1; }');
      await git(testDir, 'add', '-A');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      await writeFile(join(testDir, 'other.tmp'), 'export function onlyInUpper() { return 2; }');
      const upper = (await execFileAsync('git', ['hash-object', '-w', 'other.tmp'], { cwd: testDir })).stdout.trim();
      await rm(join(testDir, 'other.tmp'));
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${upper},src/Thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');

      const result = await walkDirectory(testDir, { excludePatterns: ['src/thing.ts'] });

      expect(result.files.map(f => f.path)).not.toContain('src/thing.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toContainEqual({ path: 'src/Thing.ts', reason: 'case-collides-in-index' });
    });

    it('detects a dirty work tree from a walk rooted below the repository', async () => {
      // `ls-files` prints paths relative to the CWD and `diff-files` relative to the repository
      // ROOT, so one directory down every dirtiness check missed, the index entry was read as the
      // bytes on disk, and the disclosure vanished — reachable with `analyze --directory`.
      await initRepo(testDir);
      await mkdir(join(testDir, 'pkg', 'src'), { recursive: true });
      await writeFile(join(testDir, 'pkg', 'src', 'Thing.ts'), 'export function sharedThing() { return 1; }');
      await git(testDir, 'add', '-A');
      const caseInsensitive = await stat(join(testDir, 'pkg', 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      const shared = (await execFileAsync('git', ['hash-object', 'pkg/src/Thing.ts'], { cwd: testDir })).stdout.trim();
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${shared},pkg/src/thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');
      // The one dirent now holds neither spelling's committed bytes.
      await writeFile(join(testDir, 'pkg', 'src', 'Thing.ts'), 'export function editedLocally() { return 2; }');

      const result = await walkDirectory(join(testDir, 'pkg'));

      // The spelling NOT on disk: the dirent is `Thing.ts`, so what git holds under `thing.ts` is
      // in no file the walk read.
      expect(result.summary.skippedTrackedSource?.files)
        .toContainEqual({ path: 'src/thing.ts', reason: 'case-collides-in-index' });
    });

    it('says nothing of a second path when git holds only one', async () => {
      // A case-only rename on a folding checkout leaves ONE index entry under git's spelling and
      // a dirent under the disk's. The pair test asked only whether the two spellings differ, so
      // the file formed a pair against its own indexed self: once edited, every answer in the
      // repository said "git tracks another path that differs from this one only in case" of a
      // repository that holds no such path, and advised renaming two files that are one.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function renamedThing() { return 1; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'one spelling');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      await rename(join(testDir, 'src', 'Thing.ts'), join(testDir, 'src', 'tmp.ts'));
      await rename(join(testDir, 'src', 'tmp.ts'), join(testDir, 'src', 'thing.ts'));
      await writeFile(join(testDir, 'src', 'thing.ts'), 'export function renamedThing() { return 2; }');

      const result = await walkDirectory(testDir);

      expect((result.summary.skippedTrackedSource?.files ?? []).map(f => f.reason))
        .not.toContain('case-collides-in-index');
    });

    it('names a collision git was told not to look at', async () => {
      // The fast path reads the index entry as the bytes on disk whenever git reports the path
      // unmodified. `--assume-unchanged` makes git report exactly that without looking, so the
      // index entry was read as the work tree's content, the two blobs matched, and the one real
      // gap in the repository went unsaid.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function alphaUpper() { return 1; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'one spelling');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      const alpha = (await execFileAsync('git', ['hash-object', 'src/Thing.ts'], { cwd: testDir })).stdout.trim();
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${alpha},src/thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');
      // The one dirent now holds neither spelling's committed bytes, so what git keeps under
      // `src/thing.ts` is in no file the walk could open.
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function betaLower() { return 2; }');
      await git(testDir, 'update-index', '--assume-unchanged', 'src/Thing.ts');

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/thing.ts', reason: 'case-collides-in-index' }]);
    });

    it('names a collision git cannot answer for', async () => {
      // A conflicted path has entries at stages 1, 2 and 3 and no stage-0 entry. Reading the last
      // of them put an arbitrary side of the merge in the comparison, and which side won decided
      // whether a real gap was disclosed at all. No stage-0 entry means no answer, and an
      // unexamined gap is named.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function alphaUpper() { return 1; }');
      await git(testDir, 'add', '-A');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      const upper = (await execFileAsync('git', ['hash-object', '-w', 'src/Thing.ts'], { cwd: testDir })).stdout.trim();
      await writeFile(join(testDir, 'other.tmp'), 'export function betaLower() { return 2; }');
      const lower = (await execFileAsync('git', ['hash-object', '-w', 'other.tmp'], { cwd: testDir })).stdout.trim();
      await rm(join(testDir, 'other.tmp'));
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${lower},src/thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');
      // Stage 3 holds the bytes on disk, so an index-to-index comparison called it settled.
      execFileSync('git', ['update-index', '--index-info'], {
        cwd: testDir,
        input: `0 ${'0'.repeat(40)}\tsrc/thing.ts\n100644 ${upper} 1\tsrc/thing.ts\n`
          + `100644 ${lower} 2\tsrc/thing.ts\n100644 ${upper} 3\tsrc/thing.ts\n`,
      });

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/thing.ts', reason: 'case-collides-in-index' }]);
    });

    it('counts the collisions past its cap instead of dropping them', async () => {
      // Breaking out of the loop put the collisions past the cap in neither lane with nothing
      // said — and a repository whose first collisions are harmless (the same blob under both
      // names) spent the whole budget before reaching the one that was not.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function alphaUpper() { return 1; }');
      await git(testDir, 'add', '-A');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      await writeFile(join(testDir, 'other.tmp'), 'export function betaLower() { return 2; }');
      const { stdout } = await execFileAsync('git', ['hash-object', '-w', 'other.tmp'], { cwd: testDir });
      await rm(join(testDir, 'other.tmp'));
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${stdout.trim()},src/thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');

      const result = await walkDirectory(testDir, { maxFoldCollisions: 0 });

      // Nothing is named, because nothing was examined — and the count says so, under its own
      // name: `omitted` counts source files the answer established were skipped, and whether
      // anything is missing under an unexamined collision was never established.
      expect(result.summary.skippedTrackedSource?.files ?? []).toEqual([]);
      expect(result.summary.skippedTrackedSource?.collisionsNotExamined).toBe(1);
      expect(result.summary.skippedTrackedSource?.omitted).toBeUndefined();
    });

    it('does not carry one walk\'s unassessed cap into the next', async () => {
      // The accumulators are reset so one walker can be re-used; this flag was not among them, so
      // a walk that really DID deny a file inherited "nothing was denied" from the walk before —
      // and the answer then described a truncated index as a whole one.
      await initRepo(testDir);
      await mkdir(join(testDir, 'a_dir'), { recursive: true });
      await mkdir(join(testDir, 'b_dir'), { recursive: true });
      await writeFile(join(testDir, 'a_dir', 'one.ts'), 'export const k = 1;');
      for (const n of ['x1.ts', 'x2.ts', 'x3.ts']) {
        await writeFile(join(testDir, 'b_dir', n), 'export const x = 1;');
      }
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'baseline');
      const walker = new FileWalker(testDir, { maxFiles: 1, maxEntries: 5 });

      // First walk: one file fills the cap, then the ENTRY budget runs out while reading the next
      // directory — nothing was denied, and nothing past that point was looked at.
      const first = await walker.walk();
      // A file that sorts first appears, so the second walk fills the cap and then meets a file it
      // must refuse: a real truncation, which the same walker must not describe as the first one.
      await writeFile(join(testDir, 'a_dir', 'aa.ts'), 'export const a = 2;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'one more');
      const second = await walker.walk();

      expect(first.summary.truncated?.assessed).toBe(false);
      // The second walk denied a real file at the cap, which is a different fact.
      expect(second.summary.truncated).toBeDefined();
      expect(second.summary.truncated?.assessed).toBeUndefined();
    });

    it('names a path git holds twice whose content is NOT what the walk indexed', async () => {
      // A repository authored where case matters holds `src/Thing.ts` and `src/thing.ts` as two
      // different files. Checked out where case folds, one is on disk: the walk indexes it, never
      // meets the other, and no skip fires — so a whole file's committed content is absent from
      // the index with nothing said about it.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'Thing.ts'), 'export function alphaWidget() { return 1; }');
      await git(testDir, 'add', '-A');
      const caseInsensitive = await stat(join(testDir, 'src', 'THING.ts')).then(() => true, () => false);
      if (!caseInsensitive) return;
      // The second file, added to the index without ever touching the work tree.
      await writeFile(join(testDir, 'other.tmp'), 'export function zebraCrossing() { return 2; }');
      const { stdout } = await execFileAsync('git', ['hash-object', '-w', 'other.tmp'], { cwd: testDir });
      await rm(join(testDir, 'other.tmp'));
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${stdout.trim()},src/thing.ts`);
      await git(testDir, 'commit', '-m', 'two files one fold apart');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toEqual(['src/Thing.ts']);
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/thing.ts', reason: 'case-collides-in-index' }]);
    });

    it('answers the fold question with a path that is on disk, not the first tracked one', async () => {
      // The probe used to try the first 32 tracked paths and give up. A sparse checkout has
      // tracked paths that are not in the work tree with a clean `git status`; 32 of those at the
      // head of the list spent the whole budget, the probe said "does not fold", and every fold
      // lane went quiet on a filesystem that does — putting this change's headline shape back in
      // neither lane. A path that is not there now answers nothing instead of answering wrongly.
      await initRepo(testDir);
      // Dot-prefixed, so these sort ahead of every other tracked path and the probe meets them
      // first — which is the whole shape: the paths it tries are the ones that are not there.
      await mkdir(join(testDir, '.aa'), { recursive: true });
      await mkdir(join(testDir, 'Build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'Build/\n');
      for (let i = 0; i < 40; i++) {
        await writeFile(join(testDir, '.aa', `f${String(i).padStart(2, '0')}.ts`), 'export const a = 1;');
      }
      await writeFile(join(testDir, 'Build', 'hand.ts'), 'export function sparseHidden() { return 1; }');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'add', '-f', 'Build/hand.ts');
      await git(testDir, 'commit', '-m', 'baseline');
      await rename(join(testDir, 'Build'), join(testDir, '_t'));
      await rename(join(testDir, '_t'), join(testDir, 'build'));
      const caseInsensitive = await stat(join(testDir, 'Build')).then(() => true, () => false);
      if (!caseInsensitive) return;
      // Still tracked, no longer in the work tree: what a sparse checkout looks like on disk.
      await rm(join(testDir, '.aa'), { recursive: true });

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toContainEqual({ path: 'Build/hand.ts', reason: 'case-differs-on-disk' });
    });

    it('does not read an untracked twin at the flipped name as case folding', async () => {
      // The probe stats a tracked file's basename in the other case. SUCCESS was taken for
      // folding — but an untracked file at the flipped name is exactly what a case-SENSITIVE
      // filesystem allows, so the one piece of positive evidence for case sensitivity switched
      // the fold lane ON where the shape it guards cannot exist. The lowercase prefix scan then
      // matched files under a differently-cased sibling folder and replaced their true reason,
      // whose `--include` remedy works, with one whose `git mv` action does nothing.
      await initRepo(testDir);
      await mkdir(join(testDir, 'Src'), { recursive: true });
      const folds = await stat(join(testDir, 'src')).then(() => true, () => false);
      if (folds) return;
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'Src/\nsrc/\n');
      await writeFile(join(testDir, 'Src', 'Foo.ts'), 'export function twinReason() { return 1; }');
      await writeFile(join(testDir, 'src', 'foo.ts'), 'export const untracked = 1;');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      // What fools the probe: a tracked file with an UNTRACKED file beside it whose name differs
      // only in case. Two such files can exist only here, so their existence is evidence of case
      // SENSITIVITY — and the probe read the successful `stat` of the second as folding.
      await mkdir(join(testDir, 'a'), { recursive: true });
      await writeFile(join(testDir, 'a', 'probe.ts'), 'export const p = 1;');
      await writeFile(join(testDir, 'a', 'PROBE.TS'), 'export const q = 1;');
      await git(testDir, 'add', '.gitignore', 'index.ts', 'a/probe.ts');
      await git(testDir, 'add', '-f', 'Src/Foo.ts');
      await git(testDir, 'commit', '-m', 'two sibling folders one fold apart');

      const result = await walkDirectory(testDir);

      // git and the disk spell this file identically, so the reason must be the one that is true
      // of it — and the one whose remedy lifts it.
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'Src/Foo.ts', reason: 'gitignore' }]);
    });

    it('names neither tracked path when two of them fold to the file on disk', async () => {
      // git's index can hold `build/Hand.ts` AND `build/HAND.ts` while a case-folding checkout has
      // one file. Either could be the file the walk met, so naming one would be a sentence about
      // a file nothing looked at — and the rename remedy would point at the wrong path. Nothing
      // is named instead.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\n');
      await writeFile(join(testDir, 'build', 'hand.ts'), 'export function twoFolds() { return 1; }');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '.gitignore', 'index.ts');
      const { stdout } = await execFileAsync('git', ['hash-object', '-w', 'build/hand.ts'], { cwd: testDir });
      const blob = stdout.trim();
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${blob},build/Hand.ts`);
      await git(testDir, 'update-index', '--add', '--cacheinfo', `100644,${blob},build/HAND.ts`);
      await git(testDir, 'commit', '-m', 'two spellings of one file');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('build/hand.ts');
      expect(result.summary.skippedTrackedSource).toBeUndefined();
    });

    it('passes over a probe candidate whose stat fails for another reason', async () => {
      // The probe answers for the WHOLE repository, and a `stat` can fail for reasons that say
      // nothing about case folding. A tracked path deleted from the work tree sorts first here;
      // answering `false` on it turned the case retry off and put the committed source file in
      // neither lane again.
      await initRepo(testDir);
      await mkdir(join(testDir, 'Build'), { recursive: true });
      await writeFile(join(testDir, 'Aaa.ts'), 'export const a = 1;');
      await writeFile(join(testDir, 'Build', 'hand.ts'), 'export function probeHidden() { return 1; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'baseline');
      await rename(join(testDir, 'Build'), join(testDir, '_t'));
      await rename(join(testDir, '_t'), join(testDir, 'build'));
      const caseInsensitive = await stat(join(testDir, 'Build')).then(() => true, () => false);
      if (!caseInsensitive) return;
      // Still tracked, gone from disk: every spelling of it fails to `stat`.
      await rm(join(testDir, 'Aaa.ts'));

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'Build/hand.ts', reason: 'case-differs-on-disk' }]);
    });

    it('keeps the built-in generated-file rules over a tracked, force-added file', async () => {
      // The spec lifts the repository's `.gitignore` for a tracked file and nothing else. Testing
      // such a file against `excludePatterns` alone indexed a committed browser build and fed a
      // single-line minified bundle to the extractors.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\n');
      await writeFile(join(testDir, 'build', 'app.min.js'), 'var a=1;\n');
      await writeFile(join(testDir, 'build', 'vendor.bundle.js'), 'var b=2;\n');
      await writeFile(join(testDir, 'build', 'real.ts'), 'export function kept() { return 1; }');
      await git(testDir, 'add', '-f', 'build/app.min.js', 'build/vendor.bundle.js', 'build/real.ts');
      await git(testDir, 'add', '.gitignore');
      await git(testDir, 'commit', '-m', 'committed build');

      const paths = (await walkDirectory(testDir)).files.map(f => f.path);

      expect(paths).toContain('build/real.ts');
      expect(paths).not.toContain('build/app.min.js');
      expect(paths).not.toContain('build/vendor.bundle.js');
    });

    it('keeps .openlore-ignore over a tracked, force-added file', async () => {
      // `.openlore-ignore` is the operator's boundary; `git add -f` is the author's word about
      // their own `.gitignore`. The author does not get to cross the operator's line.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\n');
      await writeFile(join(testDir, '.openlore-ignore'), 'build/real.ts\n');
      await writeFile(join(testDir, 'build', 'real.ts'), 'export function kept() { return 1; }');
      await git(testDir, 'add', '-f', 'build/real.ts');
      await git(testDir, 'add', '.gitignore', '.openlore-ignore');
      await git(testDir, 'commit', '-m', 'operator says no');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('build/real.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'build/real.ts', reason: 'openlore-ignore' }]);
    });

    it('indexes the committed content these folders actually hold', async () => {
      // Asking "is this a language the call-graph parser knows" dropped Objective-C under `ios/`,
      // Gradle and XML under `android/`, and the schemas this repository ships readers for. The
      // walk's own question is "is this not generated or binary".
      await initRepo(testDir);
      await mkdir(join(testDir, 'ios'), { recursive: true });
      await mkdir(join(testDir, 'android'), { recursive: true });
      await writeFile(join(testDir, 'ios', 'AppDelegate.m'), '@implementation AppDelegate\n@end\n');
      await writeFile(join(testDir, 'android', 'build.gradle'), "apply plugin: 'com.android.application'\n");
      await writeFile(join(testDir, 'android', 'schema.proto'), 'message Req { string id = 1; }\n');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'mobile');

      const paths = (await walkDirectory(testDir)).files.map(f => f.path);

      expect(paths).toContain('ios/AppDelegate.m');
      expect(paths).toContain('android/build.gradle');
      expect(paths).toContain('android/schema.proto');
    });

    it('honours restrictedIncludePatterns inside an ambiguous folder', async () => {
      // These became a no-op the moment the repository had a `.git`: the file-level guard
      // consulted the trusted include patterns only, and dropped the path before the include
      // could be honoured.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, 'build', 'shim.ts'), 'export const shim = 1;');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', 'index.ts');
      await git(testDir, 'commit', '-m', 'nothing tracked in build');

      const paths = (await walkDirectory(testDir, { restrictedIncludePatterns: ['build/**'] }))
        .files.map(f => f.path);

      expect(paths).toContain('build/shim.ts');
    });

    it('matches git\'s key against the filesystem\'s for a decomposed name', async () => {
      // macOS: git's index holds NFC, the disk may hold NFD. Compared as bytes the file was
      // unequal to itself, so it was dropped and the reason given was `untracked` — a falsehood
      // about a file git tracks.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      const decomposed = 'cafe\u0301.ts'; // e + combining acute, not U+00E9
      await writeFile(join(testDir, 'build', decomposed), 'export function brewed() { return 1; }');
      await git(testDir, 'add', '-f', `build/${decomposed}`);
      await git(testDir, 'commit', '-m', 'accented');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path.normalize('NFC')))
        .toContain(`build/${decomposed}`.normalize('NFC'));
      expect(result.summary.skippedReasons.untracked ?? 0).toBe(0);
    });

    it('still prunes an opened folder the operator excluded with a glob', async () => {
      // Only `.gitignore` is lifted for a folder git vouched for. An operator who wrote
      // `**/build` is not matched by the literal-prefix loop in `shouldSkipDirectory`, so before
      // this the whole opened subtree was walked — on a repository that does not gitignore its
      // output folder, far enough to throw the entry budget at the operator who had just said
      // "do not look here".
      await layout(testDir);
      await mkdir(join(testDir, 'pkg', 'build', 'nested'), { recursive: true });
      await writeFile(join(testDir, 'pkg', 'build', 'extra.js'), 'module.exports = 1;');
      await writeFile(join(testDir, 'pkg', 'build', 'nested', 'deep.js'), 'module.exports = 2;');

      const result = await walkDirectory(testDir, { excludePatterns: ['**/build'] });

      expect(result.files.map(f => f.path)).not.toContain('pkg/build/http.ts');
      // The DIRECTORY count, because that is the only thing that differs: the file-level rule
      // rejects these files either way, so the corpus is identical whether or not the subtree is
      // pruned. What the prune buys is not walking the folder at all — which is what the operator
      // asked for, and what keeps an opened output folder's million entries off the entry budget.
      // Root, `pkg` and `src` are visited; `pkg/build` and `pkg/build/nested` are not.
      expect(result.summary.totalDirectories).toBe(3);
      expect(result.summary.skippedReasons.pattern).toBe(1);
      // And the operator is told which tracked file their own rule hides, with the setting that
      // would bring it back.
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'pkg/build/http.ts', reason: 'pattern' }]);
    });

    it('keeps a `!` entry in excludePatterns winning over .gitignore', async () => {
      // The layers are independent matchers now, where one ordered `ignore` instance let a later
      // negation re-include what an earlier pattern rejected. The operator's own negation is the
      // one that must keep winning.
      await initRepo(testDir);
      await writeFile(join(testDir, '.gitignore'), '*.log\n');
      await writeFile(join(testDir, 'keep.log'), 'line\n');
      await writeFile(join(testDir, 'main.ts'), 'export const a = 1;');

      const result = await walkDirectory(testDir, { excludePatterns: ['!keep.log'] });

      expect(result.files.map(f => f.path)).toContain('keep.log');
    });

    it('says a pruned subtree is generated when git tracks only unindexable files in it', async () => {
      // `untracked` reads as "output nobody committed", which is false about a directory whose
      // contents git tracks. A committed lock file is `generated`.
      await initRepo(testDir);
      await mkdir(join(testDir, 'out', 'sub'), { recursive: true });
      await writeFile(join(testDir, 'out', 'kept.ts'), 'export const kept = 1;');
      await writeFile(join(testDir, 'out', 'sub', 'package-lock.json'), '{}');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'lockfile in a build folder');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('out/kept.ts');
      expect(result.summary.skippedReasons.generated).toBeGreaterThanOrEqual(1);
      expect(result.summary.skippedReasons.untracked ?? 0).toBe(0);
    });

    it('does not open a folder for a committed build artifact, nor name it as source', async () => {
      // A `.jar` or an `Assets.car` is what these folders hold. Before this each one qualified
      // its folder, was read to the 10 MB ceiling to find the NUL byte, and was then named to an
      // agent as "a source file git tracks that the index does not hold".
      await initRepo(testDir);
      await mkdir(join(testDir, 'android', 'gradle'), { recursive: true });
      await writeFile(
        join(testDir, 'android', 'gradle', 'wrapper.jar'),
        Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]),
      );
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'wrapper');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toEqual(['index.ts']);
      expect(result.summary.skippedTrackedSource).toBeUndefined();
    });

    it('does not name the spec corpus as missing source', async () => {
      // A spec file is prose ABOUT the code and mentions every symbol name in the system, so
      // citing one would answer almost any name with a false lead, and `includePatterns` — the
      // setting the disclosure offers — would index the prose. The `.vscode/` file beside it IS
      // named: it is tracked, the walk would index it, and the lookup only cites a file whose
      // text contains the symbol, so a settings file that does not mention it is never quoted.
      await initRepo(testDir);
      await mkdir(join(testDir, 'openspec', 'specs', 'alpha'), { recursive: true });
      await mkdir(join(testDir, '.vscode'), { recursive: true });
      await writeFile(join(testDir, 'openspec', 'specs', 'alpha', 'spec.md'), '# httpGet\n');
      await writeFile(join(testDir, '.vscode', 'settings.json'), '{}');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'specs and editor config');

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: '.vscode/settings.json', reason: 'directory:.vscode' }]);
    });

    it('does not let a `!` exclude pattern cross `.openlore-ignore`', async () => {
      // `excludePatterns` reaches the walk through the TRUSTED lane and a repository's own
      // `.openlore/config.json` is merged into it, so a negation tested above the operator's own
      // ignore file let a committed config re-include everything the operator had excluded.
      await initRepo(testDir);
      await writeFile(join(testDir, '.openlore-ignore'), 'src/hidden.ts\n');
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'hidden.ts'), 'export const h = 1;');
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'hidden');

      const wide = await walkDirectory(testDir, { excludePatterns: ['!**/*'] });

      expect(wide.files.map(f => f.path)).not.toContain('src/hidden.ts');
      expect(wide.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/hidden.ts', reason: 'openlore-ignore' }]);
    });

    it('says the git list was partial even with no ambiguous folder in the repository', async () => {
      // `partial` is evidence about the WHOLE record, not only about ambiguous folders: a name
      // missing from the list is a name the walk cannot put in the disclosure, so a committed
      // source file can be pruned and never named under ANY closed folder. Here `gen/` is
      // gitignored and holds the undecodable name — no `build/` or `android/` anywhere — and
      // gating the sentence on having met an ambiguous folder put that file behind a silence.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await mkdir(join(testDir, 'gen'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'gen/\n');
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'no ambiguous folder');

      // A genuinely PARTIAL list, or the case proves nothing: a tracked name that is not valid
      // UTF-8 is dropped from the list by name, and that is what makes the list partial. The
      // path is a Buffer, because a JavaScript string cannot carry a lone 0xFF — it would be
      // encoded as valid UTF-8. Not on Windows, which has no such filename.
      // Through a SHELL, and in the index only: macOS refuses to create such a filename on disk
      // (EILSEQ), and a JavaScript argument string cannot carry a lone 0xFF either — it would be
      // re-encoded as valid UTF-8. `printf` in the shell produces the raw byte. Not on Windows.
      if (process.platform !== 'win32') {
        await writeFile(join(testDir, 'src', 'bad.ts'), 'export const bad = 1;\n');
        const { stdout: blob } = await execFileAsync('git', ['hash-object', '-w', 'src/bad.ts'], { cwd: testDir });
        await execFileAsync('sh', ['-c',
          `git update-index --add --cacheinfo 100644,${blob.trim()},"src/$(printf '\\377').ts"`,
        ], { cwd: testDir });
        await rm(join(testDir, 'src', 'bad.ts'));
      }

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('src/ok.ts');
      if (process.platform !== 'win32') {
        expect(result.summary.trackedListingUnavailable).toBe('partial');
      }
    });

    it('states which build-named folders it opened and how many files came from them', async () => {
      // The admit direction needs a receipt. A repository that commits source under `build/` had
      // its index grow with nothing said anywhere — no line, no field — so an operator whose
      // index tripled had no way to learn why, or that an exclusion is the remedy.
      await initRepo(testDir);
      await mkdir(join(testDir, 'pkg', 'build'), { recursive: true });
      await writeFile(join(testDir, 'pkg', 'build', 'shim.ts'), 'export function shim() { return 1; }');
      await writeFile(join(testDir, 'pkg', 'build', 'other.ts'), 'export function other() { return 2; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'hand-written build folder');

      const result = await walkDirectory(testDir);

      expect(result.summary.trackedSourceAdmitted).toEqual({ directories: [{ path: 'pkg/build/', files: 2 }] });
    });

    it('says nothing about admitted folders when it opened none', async () => {
      // Nothing new means nothing said: on a repository with no such folder the receipt would be
      // a standing line about a decision the walk never made.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'plain');

      const result = await walkDirectory(testDir);

      expect(result.summary.trackedSourceAdmitted).toBeUndefined();
    });

    it('indexes a committed file no generator claims, rather than guessing it is output', async () => {
      // The rule that stood here guessed from the filename: `build/httpGet.js` was excluded
      // because a tracked `src/httpGet.ts` existed. That hid hand-written source on a bare
      // basename collision — `bin/cli.js` killed by an unrelated `src/cli.ts` — and the file was
      // then in NEITHER lane: absent from the index and unnameable in the disclosure, because the
      // folder was open and only a CLOSED folder records what is under it. It also missed every
      // content-hashed bundle and every plain-JavaScript project, so it still produced the
      // insertion-point false lead it was written to stop.
      //
      // A filename cannot tell compiled output from hand-written source. What is committed and
      // carries no generator signal is indexed, and the receipt names the folder so one flag
      // excludes it: a visible, reversible cost instead of a hidden file.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await mkdir(join(testDir, 'bin'), { recursive: true });
      await writeFile(join(testDir, 'src', 'cli.ts'), 'export function unrelated() { return 1; }');
      await writeFile(join(testDir, 'bin', 'cli.js'), 'export function handCraftedEntry() { return 2; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a basename collision');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('bin/cli.js');
      expect(result.summary.trackedSourceAdmitted).toEqual({ directories: [{ path: 'bin/', files: 1 }] });
    });

    it('does not index a file a generator wrote, even inside an open folder', async () => {
      // The two signals left are the generator's own statement, per file, and neither can
      // collide with another file: a source map committed beside it, and a minified name. The
      // hand-written file in the same folder is still indexed, which is the point of the change.
      await initRepo(testDir);
      await mkdir(join(testDir, 'out'), { recursive: true });
      await writeFile(join(testDir, 'out', 'shim.js'), 'export function handWrittenShim() { return 1; }');
      await writeFile(join(testDir, 'out', 'bundle.js'), 'export function bundled() { return 2; }');
      await writeFile(join(testDir, 'out', 'bundle.js.map'), '{"version":3}');
      await writeFile(join(testDir, 'out', 'vendor.min.js'), 'export function v() { return 3; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'generator output beside source');

      const paths = (await walkDirectory(testDir)).files.map(f => f.path);

      expect(paths).toContain('out/shim.js');
      expect(paths).not.toContain('out/bundle.js');
      expect(paths).not.toContain('out/vendor.min.js');
    });

    it('can still name a file a generator signal kept out of an open folder', async () => {
      // A rule that keeps a committed file out needs a safety net, or it reproduces the silence
      // the change exists to remove. The open-folder lane had none: `recordSkippedTrackedSource`
      // was reachable only from the CLOSED-folder path, so a `.map` sibling beside a
      // hand-written file put that file in NEITHER lane — out of the index and unnameable.
      await initRepo(testDir);
      await mkdir(join(testDir, 'target'), { recursive: true });
      await writeFile(join(testDir, 'target', 'levels.ts'), 'export function levelTable() { return 1; }');
      await writeFile(join(testDir, 'target', 'levels.ts.map'), '{"version":3}');
      await writeFile(join(testDir, 'target', 'keep.ts'), 'export function kept() { return 2; }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a map beside hand-written source');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('target/keep.ts');
      expect(result.files.map(f => f.path)).not.toContain('target/levels.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual(expect.arrayContaining([{ path: 'target/levels.ts', reason: 'generator-signal' }]));
    });

    it('names a tracked file that is a symbolic link out of the repository', async () => {
      // All three directory-loop symlink branches record; the two FILE branches did not, so a
      // tracked `src/linked.ts` pointing outside was in neither lane — and the sentence written
      // for it ("read that file directly, or index its real path instead of the link") was
      // unreachable for a file, the only shape with a real path to index.
      await initRepo(testDir);
      const outside = join(testDir, '..', `outside-${process.pid}`);
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'real.ts'), 'export function outsideSymbol() { return 1; }');
      await mkdir(join(testDir, 'src'), { recursive: true });
      await symlink(join(outside, 'real.ts'), join(testDir, 'src', 'linked.ts'));
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a link out of the repository');

      const result = await walkDirectory(testDir);
      await rm(outside, { recursive: true, force: true });

      expect(result.files.map(f => f.path)).not.toContain('src/linked.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/linked.ts', reason: 'symlink:outside-root' }]);
    });

    it('names a tracked file that is a pipe on disk, reached directly', async () => {
      // Under the `isSymlink` gate this covered only a LINK to a pipe, so a tracked `src/pipe.ts`
      // replaced on disk by a FIFO fell past both of the walk's lists and was dropped with no
      // record of any kind: not indexed, not disclosed, not even in the per-reason skip counts.
      // `orient` then gave the bare "no such symbol" the whole change exists to remove.
      // A FIFO is not a Windows concept, and `mkfifo` is not on its PATH.
      if (process.platform === 'win32') return;
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, 'src', 'pipe.ts'), 'export function pipedThing() { return 1; }');
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a file later replaced by a pipe');
      await rm(join(testDir, 'src', 'pipe.ts'));
      await execFileAsync('mkfifo', [join(testDir, 'src', 'pipe.ts')]);

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('src/pipe.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/pipe.ts', reason: 'not-a-regular-file' }]);
    });

    it('names a tracked symbolic link that leads nowhere, or to a pipe', async () => {
      // Where a link to a FILE really lands. A symlink dirent reports `DT_LNK`, so
      // `entry.isFile()` is false and the walk `stat`s the target to classify it — a DANGLING
      // link therefore never reaches the file loop's own symlink branches, and the record added
      // for them was dead for the very case it documented. Both of these were in neither lane.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src'), { recursive: true });
      await symlink(join(testDir, 'src', 'nowhere.ts'), join(testDir, 'src', 'dangling.ts'));
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a link that leads nowhere');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('src/dangling.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/dangling.ts', reason: 'symlink:unresolvable' }]);
    });

    it('names a tracked file under `dist/`, a folder it does not open', async () => {
      // `dist/` is the most common layout for committed build output in a JavaScript repository,
      // and `dist` is not a name git may overrule, so the walk is right not to open it. But it
      // was also on the never-NAMED list, so an agent asking about the only declaration of a
      // symbol in a hand-written `dist/*.ts` got a bare "no such symbol" — the silence this
      // change exists to remove, one folder name over from the ones it fixed.
      await initRepo(testDir);
      await mkdir(join(testDir, 'dist'), { recursive: true });
      await mkdir(join(testDir, 'vendor'), { recursive: true });
      await mkdir(join(testDir, 'openspec', 'specs', 'x'), { recursive: true });
      await writeFile(join(testDir, 'dist', 'handy.ts'), 'export function distOnlyThing() { return 1; }');
      await writeFile(join(testDir, 'vendor', 'other.ts'), 'export function someoneElsesThing() { return 2; }');
      await writeFile(join(testDir, 'openspec', 'specs', 'x', 'spec.md'), '# x\n\nNames distOnlyThing.\n');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a hand-written file in dist');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('dist/handy.ts');
      // The committed dependency tree and the spec corpus stay silent, which is the half of this
      // rule that keeps it honest: naming `vendor/` advises indexing another project's code, and
      // the spec corpus is prose that mentions every symbol name in the system.
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'dist/handy.ts', reason: 'directory:dist' }]);
    });

    it('names a file a generator signal kept out one directory deeper, too', async () => {
      // One directory down from the case above, and nine rounds did not see it. A subtree whose
      // ONLY tracked source carries a generator signal is never opened, so the DIRECTORY branch
      // pruned it with one aggregate count and no path — the bare "no such symbol" again, at
      // depth 2. Its comment said "nothing is hidden by this", which stopped being true the day
      // the generator-signal rule was written.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build', 'levels'), { recursive: true });
      await writeFile(join(testDir, 'build', 'tool.ts'), 'export function handTool() { return 1; }');
      await writeFile(join(testDir, 'build', 'levels', 'app.js'), 'export function levelApp() { return 2; }');
      await writeFile(join(testDir, 'build', 'levels', 'app.js.map'), '{"version":3}');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a signed file in a subtree');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('build/tool.ts');
      expect(result.files.map(f => f.path)).not.toContain('build/levels/app.js');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual(expect.arrayContaining([{ path: 'build/levels/app.js', reason: 'generator-signal' }]));
    });

    it('names the deepest opened folder a file sits under, with its own count', async () => {
      // The receipt named the FIRST ambiguous segment and carried one total, so an Android
      // repository whose `android/build/` holds thousands of generated files read as
      // "android/ (3000)" — the operator excluded `android/`, losing the hand-written app source
      // with it, when `android/build/` was the folder to exclude.
      await initRepo(testDir);
      await mkdir(join(testDir, 'android', 'app'), { recursive: true });
      await mkdir(join(testDir, 'android', 'build', 'generated'), { recursive: true });
      await writeFile(join(testDir, 'android', 'app', 'Main.java'), 'class Main { void run() {} }');
      await writeFile(join(testDir, 'android', 'build', 'generated', 'R.java'), 'class R { void id() {} }');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'nested build folder');

      const result = await walkDirectory(testDir);

      expect(result.summary.trackedSourceAdmitted).toEqual({
        directories: [
          { path: 'android/', files: 1 },
          { path: 'android/build/', files: 1 },
        ],
      });
    });

    it('admits a hand-written declaration file that is the only one of its name', async () => {
      // A blanket `.d.ts` rule hid a hand-written ambient declaration — the only declaration of
      // its symbol — and the same file is indexed normally at `src/x.d.ts`, so the rule made one
      // file source at one path and not at another.
      await initRepo(testDir);
      await mkdir(join(testDir, 'out'), { recursive: true });
      await writeFile(join(testDir, 'out', 'ambient.d.ts'), "declare module 'legacy-thing';\n");
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'hand-written ambient');

      const paths = (await walkDirectory(testDir)).files.map(f => f.path);

      expect(paths).toContain('out/ambient.d.ts');
    });

    it('says nothing about an admitted folder git did not open', async () => {
      // The receipt counted every ambiguous-named path, so a `build/` with nothing tracked in
      // it, forced in by `includePatterns`, printed "Indexed 1 file(s) under build/ because git
      // tracks source there. Exclude a folder with --exclude" — both halves false, and an
      // operator following the advice saw no change, because an include outranks an exclude.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\n');
      await writeFile(join(testDir, 'build', 'forced.ts'), 'export const f = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'untracked build');

      const result = await walkDirectory(testDir, { includePatterns: ['build/**'] });

      expect(result.files.map(f => f.path)).toContain('build/forced.ts');
      expect(result.summary.trackedSourceAdmitted).toBeUndefined();
    });

    it('does not index a linked worktree\'s `.git` pointer file as source', async () => {
      // `.git` is a FILE in a linked worktree and in a submodule, and the directory rules are
      // directory-only, so it entered the corpus as a source file.
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(join(testDir, '.git'), 'gitdir: /somewhere/else/.git/worktrees/wt\n');
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');

      const paths = (await walkDirectory(testDir)).files.map(f => f.path);

      expect(paths).toContain('src/ok.ts');
      expect(paths).not.toContain('.git');
    });

    it('says the git list is unreadable for a worktree whose gitdir is gone, not that there is no repository', async () => {
      // git says `fatal: not a git repository: (null)` for a linked worktree whose gitdir has
      // been pruned — the SAME prose as an unpacked tarball, with a work tree full of committed
      // source physically present. Classifying on that prose walked it by name alone and said
      // nothing. The test is what is on disk: a `.git` entry here means a repository is present.
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.git'), 'gitdir: /nonexistent/.git/worktrees/gone\n');
      await writeFile(join(testDir, 'build', 'real.ts'), 'export function realThing() { return 1; }');

      const result = await walkDirectory(testDir);

      expect(result.summary.trackedListingUnavailable).toBe('unavailable');
    });

    it('names tracked source under a pruned dot-directory', async () => {
      // `.config/`, `.scripts/` and `.ci/` hold hand-written code in real repositories, and
      // `includePatterns` is the remedy for them. Suppressing the whole class as "tooling
      // metadata" reopened exactly the silent hole this change exists to close.
      await initRepo(testDir);
      await mkdir(join(testDir, '.config'), { recursive: true });
      await writeFile(join(testDir, '.config', 'build.ts'), 'export function conf() { return 1; }');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'dot config');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('.config/build.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: '.config/build.ts', reason: 'directory:.config' }]);
    });

    it('says the list was partial even when the folder it hid in was opened', async () => {
      // The gap bites hardest where nothing was PRUNED: the folder is open because one tracked
      // file vouched for it, and the name missing from the list is then dropped as untracked
      // INSIDE it. Gating this disclosure on "a folder was pruned" lost exactly that case.
      if (process.platform === 'win32') return;
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, 'build', 'good.ts'), 'export const good = 1;');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'opened build folder');
      const { stdout: blob } = await execFileAsync('git', ['hash-object', '-w', 'index.ts'], { cwd: testDir });
      await execFileAsync('sh', ['-c',
        `git update-index --add --cacheinfo 100644,${blob.trim()},"build/$(printf '\\377').ts"`,
      ], { cwd: testDir });

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('build/good.ts');
      expect(result.summary.trackedListingUnavailable).toBe('partial');
    });

    it('says the list was partial when a submodule subtree is on disk and absent from it', async () => {
      // The requirement's own second sentence, with no test: `git ls-files --recurse-submodules`
      // exits 0 and simply OMITS a submodule whose gitdir is gone, so the subtree is walked with
      // nothing in the list to vouch for it. That is the shape `submoduleSubtreeMissing` exists
      // to catch, and it was production code no test touched.
      if (process.platform === 'win32') return;
      const sub = join(testDir, 'sub');
      const sup = join(testDir, 'sup');
      await mkdir(sub, { recursive: true });
      await mkdir(sup, { recursive: true });
      await initRepo(sub);
      await writeFile(join(sub, 'a.ts'), 'export const a = 1;');
      await git(sub, 'add', '-A');
      await git(sub, 'commit', '-m', 'the submodule');
      await initRepo(sup);
      await writeFile(join(sup, 'root.ts'), 'export const r = 1;');
      await git(sup, 'add', '-A');
      await git(sup, 'commit', '-m', 'the superproject');
      const added = await execFileAsync('git', ['-c', 'protocol.file.allow=always',
        'submodule', 'add', sub, 'mod'], { cwd: sup }).then(() => true, () => false);
      if (!added) return;
      await git(sup, 'commit', '-m', 'add the submodule');
      await rm(join(sup, '.git', 'modules', 'mod'), { recursive: true, force: true });

      const result = await walkDirectory(sup);

      expect(result.summary.trackedListingUnavailable).toBe('partial');
    });

    it('reports a `!` exclude pattern that matched nothing', async () => {
      // The negation is a FILE-level rule, so one naming a file inside a `.gitignore`d directory
      // does nothing: the directory is pruned before the file is tested. That was silent, which
      // is the config no-op this receipt exists to surface.
      await initRepo(testDir);
      await writeFile(join(testDir, '.gitignore'), 'gen/\n');
      await mkdir(join(testDir, 'gen'), { recursive: true });
      await writeFile(join(testDir, 'gen', 'keep.ts'), 'export const k = 1;');
      await writeFile(join(testDir, 'main.ts'), 'export const m = 1;');
      await git(testDir, 'add', '-f', 'gen/keep.ts', 'main.ts', '.gitignore');
      await git(testDir, 'commit', '-m', 'gitignored dir');

      const result = await walkDirectory(testDir, { excludePatterns: ['!gen/keep.ts'] });

      expect(result.files.map(f => f.path)).not.toContain('gen/keep.ts');
      expect(result.summary.includePatternsUnmatched).toEqual(['gen/keep.ts']);
    });

    it('does not let a `!` exclude pattern reach inside a built-in skipped folder', async () => {
      // Both halves of this are repository-authorable: `analysis.excludePatterns` is merged into
      // the trusted lane, and `analysis.includePatterns` forces directories open. With the
      // negation above the built-in directory scan, the pair pulled files out of a committed
      // `node_modules/` that matched no include pattern of their own.
      await initRepo(testDir);
      await mkdir(join(testDir, 'node_modules', 'dep', 'deep'), { recursive: true });
      await writeFile(join(testDir, 'node_modules', 'dep', 'index.ts'), 'export const d = 1;');
      await writeFile(join(testDir, 'node_modules', 'dep', 'deep', 'x.js'), 'module.exports = 1;');
      await writeFile(join(testDir, 'main.ts'), 'export const m = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'vendored deps');

      const result = await walkDirectory(testDir, {
        excludePatterns: ['!**/*'],
        restrictedIncludePatterns: ['node_modules/dep/index.ts'],
      });

      // The include pattern names one file and gets it; the negation pulls nothing else out.
      expect(result.files.map(f => f.path).filter(p => p.startsWith('node_modules/')))
        .toEqual(['node_modules/dep/index.ts']);
    });

    it('maps the two spellings of one accented name to a single key', () => {
      // The platform-independent half of the decomposed-filename case above, which only bites on
      // a filesystem that hands back the bytes it was given (macOS). On Linux CI git and the disk
      // agree, so that test passes with the normalization removed; this one does not.
      const composed = 'build/caf\u00e9.ts';
      const decomposed = 'build/cafe\u0301.ts';
      expect(composed).not.toBe(decomposed);
      expect(normalizeRepositoryKey(decomposed)).toBe(composed);
      expect(normalizeRepositoryKey(composed)).toBe(composed);
    });

    it('sees the source a submodule commits in such a folder', async () => {
      // A superproject lists a submodule as ONE gitlink path, never its contents, so the walk
      // reported a complete corpus while the committed source under `mod/build` was missed.
      const sub = join(testDir, '..', `${basename(testDir)}-sub`);
      await mkdir(join(sub, 'build'), { recursive: true });
      await initRepo(sub);
      await writeFile(join(sub, 'build', 'inner.ts'), 'export function inner() { return 1; }');
      await writeFile(join(sub, 'top.ts'), 'export const top = 1;');
      await git(sub, 'add', '-A');
      await git(sub, 'commit', '-m', 'submodule');

      await initRepo(testDir);
      await writeFile(join(testDir, 'root.ts'), 'export const root = 1;');
      await git(testDir, 'add', 'root.ts');
      await git(testDir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod');
      await git(testDir, 'commit', '-m', 'with submodule');

      try {
        const paths = (await walkDirectory(testDir)).files.map(f => f.path);
        expect(paths).toContain('mod/build/inner.ts');
      } finally {
        // In a `finally`, because this fixture is a SIBLING of `testDir` and the suite's own
        // teardown does not know about it: a failed assertion would leak a git repository into
        // the temp directory on every run.
        await rm(sub, { recursive: true, force: true });
      }
    });

    it('does not walk a subtree of an opened folder that leads to no tracked file', async () => {
      // The budget bound: a repository that does not gitignore its output directory would
      // otherwise walk every entry in it, and either exceed the entry budget or brand a complete
      // corpus truncated. One `untracked` skip for the subtree, not one per file in it.
      await initRepo(testDir);
      await mkdir(join(testDir, 'out', 'junk', 'deeper'), { recursive: true });
      await writeFile(join(testDir, 'out', 'kept.ts'), 'export const kept = 1;');
      for (const n of ['a', 'b', 'c']) {
        await writeFile(join(testDir, 'out', 'junk', `${n}.ts`), `export const ${n} = 1;`);
        await writeFile(join(testDir, 'out', 'junk', 'deeper', `${n}.ts`), `export const d${n} = 1;`);
      }
      await git(testDir, 'add', '-f', 'out/kept.ts');
      await git(testDir, 'commit', '-m', 'one tracked file');

      const result = await walkDirectory(testDir);
      const paths = result.files.map(f => f.path);

      expect(paths).toContain('out/kept.ts');
      expect(paths.filter(pth => pth.startsWith('out/junk'))).toEqual([]);
      // The subtree is pruned at `out/junk`, so its six files are never visited one by one.
      expect(result.summary.skippedReasons.untracked).toBe(1);
    });

    it('says nothing about git in a directory that is not a repository', async () => {
      // Not the same as a read failure, and not disclosed: nothing is committed here, so no
      // folder name is overruling anything and nothing is hidden from an agent — the name rule
      // is simply the only rule, as it was before this change. An extracted tarball or an
      // unpacked package would otherwise carry "OpenLore could not read git's list" forever.
      const inWorkTree = await git(testDir, 'rev-parse', '--git-dir').then(() => true, () => false);
      if (inWorkTree) return;
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, 'build', 'shim.ts'), 'export const shim = 1;');
      await writeFile(join(testDir, 'index.ts'), 'export const x = 1;');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toEqual(['index.ts']);
      expect(result.summary.trackedListingUnavailable).toBeUndefined();
      expect(result.summary.skippedTrackedSource).toBeUndefined();
    });

    it('says so when git could not read the list of a real repository', async () => {
      // The genuine degradation: a repository whose index git cannot read. The folder names then
      // decide alone — the behaviour before this change — and the walk says so, because committed
      // source under `build/` may be missing from the corpus with nothing to name it.
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      await layout(testDir);
      await chmod(join(testDir, '.git', 'index'), 0o000);
      const readable = await readFile(join(testDir, '.git', 'index')).then(() => true, () => false);
      if (readable) return;

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toEqual(['src/main.ts']);
      expect(result.summary.trackedListingUnavailable).toBe('unavailable');
      await chmod(join(testDir, '.git', 'index'), 0o600);
    });

    it('names the SUBTREE of a tracked directory that is no longer a directory on disk', async () => {
      // The record for a pipe or a dangling link names the entry's OWN path. When the path git
      // tracks as a DIRECTORY is a pipe on disk, the entry never reaches the directory loop, so
      // `recordSkippedTrackedSourceUnder` — the only call that names a pruned subtree — was
      // never made, and every tracked file beneath it was in neither lane while the per-reason
      // count claimed one file. `src/widget` is not itself tracked, so without the subtree call
      // the disclosure is empty.
      // A FIFO is not a Windows concept, and `mkfifo` is not on its PATH.
      if (process.platform === 'win32') return;
      await initRepo(testDir);
      await mkdir(join(testDir, 'src', 'widget'), { recursive: true });
      await writeFile(join(testDir, 'src', 'widget', 'alpha.ts'), 'export function alphaThing() { return 1; }');
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a directory later replaced by a pipe');
      await rm(join(testDir, 'src', 'widget'), { recursive: true });
      await execFileAsync('mkfifo', [join(testDir, 'src', 'widget')]);

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('src/widget/alpha.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/widget/alpha.ts', reason: 'ancestor-not-a-directory' }]);
    });

    it('names the subtree of a tracked directory that is a dangling link on disk', async () => {
      // The same shape through the classifier's other branch. Visible side by side with
      // `symlink:outside-root`, which uses `recordSkipUnder` and therefore always named its
      // subtree: one lane each, from one `continue` apart.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src', 'widget'), { recursive: true });
      await writeFile(join(testDir, 'src', 'widget', 'alpha.ts'), 'export function alphaThing() { return 1; }');
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a directory later replaced by a dangling link');
      await rm(join(testDir, 'src', 'widget'), { recursive: true });
      await symlink(join(testDir, 'src', 'gone'), join(testDir, 'src', 'widget'));

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toEqual([{ path: 'src/widget/alpha.ts', reason: 'ancestor-not-a-directory' }]);
    });

    it('names the subtree of a tracked directory that is a REGULAR FILE on disk', async () => {
      // The shape the first two subtree records do NOT cover: a regular file, or a link to one,
      // sets `isFile`, so the entry goes to the file loop — and that loop names no subtree. The
      // reason's own sentence says "a pipe, a device, a regular file, or a link that leads
      // nowhere", and the regular file was the one producing no record at all.
      await initRepo(testDir);
      await mkdir(join(testDir, 'src', 'widget'), { recursive: true });
      await writeFile(join(testDir, 'src', 'widget', 'alpha.ts'), 'export function alphaThing() { return 1; }');
      await writeFile(join(testDir, 'src', 'ok.ts'), 'export const o = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a directory later replaced by a file');
      await rm(join(testDir, 'src', 'widget'), { recursive: true });
      await writeFile(join(testDir, 'src', 'widget'), 'notes, not a directory\n');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('src/widget/alpha.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toContainEqual({ path: 'src/widget/alpha.ts', reason: 'ancestor-not-a-directory' });
    });

    it('names the subtree of a tracked directory that is a LINK to a regular file', async () => {
      await initRepo(testDir);
      await mkdir(join(testDir, 'src', 'widget'), { recursive: true });
      await writeFile(join(testDir, 'src', 'widget', 'alpha.ts'), 'export function alphaThing() { return 1; }');
      await writeFile(join(testDir, 'src', 'notes.txt'), 'notes\n');
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a directory later replaced by a link to a file');
      await rm(join(testDir, 'src', 'widget'), { recursive: true });
      await symlink(join(testDir, 'src', 'notes.txt'), join(testDir, 'src', 'widget'));

      const result = await walkDirectory(testDir);

      expect(result.summary.skippedTrackedSource?.files)
        .toContainEqual({ path: 'src/widget/alpha.ts', reason: 'ancestor-not-a-directory' });
    });

    it('names a file the path it met this directory by first did not admit', async () => {
      // The premise "its files are in the corpus already" is CONDITIONAL. The first path is a
      // different repository path, so the file-level rules run against it — and `.gitignore` is
      // lifted only for a path git tracks. A file-level ignore line therefore rejects the file
      // under the link's path while git force-added it under the real one, so counting the
      // second visit and naming nothing left the file neither indexed nor nameable.
      await initRepo(testDir);
      await mkdir(join(testDir, 'build'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'build/\nhand.ts\n');
      await writeFile(join(testDir, 'build', 'hand.ts'), 'export function handWrittenThing() { return 1; }');
      await writeFile(join(testDir, 'src.ts'), 'export const s = 1;');
      await symlink(join(testDir, 'build'), join(testDir, 'alink'));
      await git(testDir, 'add', '-A');
      await git(testDir, 'add', '-f', 'build/hand.ts');
      await git(testDir, 'commit', '-m', 'a force-added file reachable through an earlier link');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).not.toContain('alink/hand.ts');
      expect(result.summary.skippedTrackedSource?.files)
        .toContainEqual({ path: 'build/hand.ts', reason: 'symlink:already-visited' });
    });

    it('does NOT name a directory the walk already indexed under a link to it', async () => {
      // A real directory reachable both directly and through a link that sorts earlier: the
      // walk indexes its files under the LINK's path and meets the real path second. Recording
      // the real path as skipped tracked source said OpenLore could not read a file it had just
      // read, on every unfound name in the repository, with an action that is a no-op. The
      // content is in the corpus, so there is no gap to disclose — only a count.
      await initRepo(testDir);
      await mkdir(join(testDir, 'pkg', 'impl'), { recursive: true });
      await writeFile(join(testDir, 'pkg', 'impl', 'x.ts'), 'export function aliasedThing() { return 1; }');
      await symlink(join(testDir, 'pkg', 'impl'), join(testDir, 'aaa'));
      await git(testDir, 'add', '-A');
      await git(testDir, 'commit', '-m', 'a directory reachable twice');

      const result = await walkDirectory(testDir);

      const paths = result.files.map(f => f.path);
      expect(paths.some(p => p.endsWith('x.ts'))).toBe(true);
      expect(result.summary.skippedTrackedSource).toBeUndefined();
      expect(result.summary.skippedReasons['symlink:already-visited']).toBe(1);
    });

    it('says the list is unreadable even where no ambiguous folder was met', async () => {
      // The gate was `unavailable && prunedAmbiguousDirectory`, and the argument for disclosing
      // `partial` — a name missing from the list is a name the disclosure cannot write — is
      // STRONGEST here: with no list at all EVERY name is missing, so a force-added source file
      // is in neither lane. This repository holds no `build`, `out`, `android` or other
      // ambiguous folder, so under the gate it disclosed nothing of any kind.
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      await initRepo(testDir);
      await mkdir(join(testDir, 'gen'), { recursive: true });
      await writeFile(join(testDir, '.gitignore'), 'gen/\n');
      await writeFile(join(testDir, 'gen', 'x.ts'), 'export const x = 1;');
      await writeFile(join(testDir, 'keep.ts'), 'export const k = 1;');
      await git(testDir, 'add', '-A');
      await git(testDir, 'add', '-f', 'gen/x.ts');
      await git(testDir, 'commit', '-m', 'a force-added file and no ambiguous folder');
      await chmod(join(testDir, '.git', 'index'), 0o000);
      const readable = await readFile(join(testDir, '.git', 'index')).then(() => true, () => false);
      if (readable) return;

      const result = await walkDirectory(testDir);

      expect(result.summary.trackedListingUnavailable).toBe('unavailable');
      await chmod(join(testDir, '.git', 'index'), 0o600);
    });

    it('keeps indexing the untracked files in the ORDINARY folders above it', async () => {
      await layout(testDir);
      // An untracked file in `pkg/`, which the walk only descends on its way to `pkg/build`.
      await writeFile(join(testDir, 'pkg', 'scratch.ts'), 'export const scratch = 1;');

      const result = await walkDirectory(testDir);

      expect(result.files.map(f => f.path)).toContain('pkg/scratch.ts');
    });

    it('keeps the untracked output in a SUBFOLDER of the opened folder out', async () => {
      await initRepo(testDir);
      // Tracked source two levels inside `build`, so the walk opens the subfolder too, plus an
      // untracked sibling there and a subfolder nothing tracked in at all.
      await mkdir(join(testDir, 'build', 'deep'), { recursive: true });
      await mkdir(join(testDir, 'build', 'stale'), { recursive: true });
      await writeFile(join(testDir, 'build', 'deep', 'a.ts'), 'export const a = 1;');
      await writeFile(join(testDir, 'build', 'deep', 'b.ts'), 'export const b = 2;');
      await writeFile(join(testDir, 'build', 'stale', 'old.ts'), 'export const old = 3;');
      await git(testDir, 'add', '-f', 'build/deep/a.ts');
      await git(testDir, 'commit', '-m', 'one tracked file, deep');

      const result = await walkDirectory(testDir);
      const paths = result.files.map(f => f.path);

      expect(paths).toContain('build/deep/a.ts');
      expect(paths).not.toContain('build/deep/b.ts');
      expect(paths).not.toContain('build/stale/old.ts');
      // Named for what it is — untracked output in an opened folder — not as a pattern match,
      // which is the reason the built-in ignore layer would otherwise have given. Two: the
      // untracked file beside the tracked one, and the whole `build/stale` subtree, which is
      // pruned at the directory rather than walked file by file.
      expect(result.summary.skippedReasons.untracked).toBe(2);
    });

    it('lets includePatterns override the tracked-only rule inside an opened folder', async () => {
      await layout(testDir);

      const result = await walkDirectory(testDir, { includePatterns: ['pkg/build/**'] });

      const paths = result.files.map(f => f.path);
      expect(paths).toContain('pkg/build/http.ts');
      expect(paths).toContain('pkg/build/out.js');
    });
  });

  describe('traversal resource bounds', () => {
    it('fails closed before retaining more than the entry budget', async () => {
      await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(join(testDir, `file-${index}.ts`), '')));
      await expect(walkDirectory(testDir, { maxEntries: 4 })).rejects.toThrow(/entry budget exceeded/i);
    });

    it('fails closed when the directory depth budget is exceeded', async () => {
      await mkdir(join(testDir, 'one', 'two'), { recursive: true });
      await writeFile(join(testDir, 'one', 'two', 'deep.ts'), '');
      await expect(walkDirectory(testDir, { maxDepth: 1 })).rejects.toThrow(/depth budget exceeded/i);
    });
  });
});
