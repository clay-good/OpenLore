import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

interface ExecutableOptions { cwd?: string | URL; env?: NodeJS.ProcessEnv }

/** The external PATH shared by entry-point lookup and subprocess interpreter lookup. */
function externalPath(options?: ExecutableOptions) {
  const cwd = options?.cwd instanceof URL ? fileURLToPath(options.cwd) : options?.cwd ?? process.cwd();
  // Native canonicalization expands Windows 8.3 names; the JS implementation
  // can retain an alias and make two names of the repository look unrelated.
  let root = realpathSync.native(cwd);
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) root = dir;
    if (dirname(dir) === dir) break;
  }
  const inside = (path: string): boolean => {
    const rel = relative(root, path);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  const env = options?.env ?? process.env;
  const pathKey = process.platform === 'win32' ? Object.keys(env).sort().find(key => key.toUpperCase() === 'PATH') : 'PATH';
  const pathValue = (pathKey ? env[pathKey] : undefined)
    ?? (process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin') ?? '';
  const directories: string[] = [];
  for (const entry of pathValue.split(delimiter)) {
    const dir = process.platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!isAbsolute(dir) || inside(dir)) continue;
    try {
      const canonical = realpathSync.native(dir);
      if (!inside(canonical)) directories.push(canonical);
    } catch { /* Missing or inaccessible PATH entry. */ }
  }
  return { env, pathKey: pathKey ?? 'PATH', directories, inside };
}

/** Keep shebang interpreters and nested helper commands out of the repository too. */
export function externalExecutableEnv(options?: ExecutableOptions): NodeJS.ProcessEnv {
  const { env, pathKey, directories } = externalPath(options);
  return { ...env, [pathKey]: directories.join(delimiter) };
}

/** Resolve bare helpers without Windows cwd search or repository-owned PATH entries. */
export function resolveExternalExecutable(file: string, options?: ExecutableOptions): string {
  // Explicit executable paths are operator choices, rather than implicit lookup.
  if (file !== basename(file)) return file;
  const { directories, inside } = externalPath(options);
  const name = process.platform === 'win32' && !file.toLowerCase().endsWith('.exe') ? `${file}.exe` : file;
  for (const dir of directories) {
    try {
      const candidate = realpathSync.native(join(dir, name));
      if (inside(candidate) || !statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next external PATH entry. */ }
  }
  throw Object.assign(new Error(`Executable must resolve outside the analyzed repository: ${file}`), { code: 'ENOENT' });
}
