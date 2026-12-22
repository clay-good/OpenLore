import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Resolve bare helpers without Windows cwd search or repository-owned PATH entries. */
export function resolveExternalExecutable(
  file: string,
  options?: { cwd?: string | URL; env?: NodeJS.ProcessEnv },
): string {
  // Explicit executable paths are operator choices, rather than implicit lookup.
  if (file !== basename(file)) return file;
  const cwd = options?.cwd instanceof URL ? fileURLToPath(options.cwd) : options?.cwd ?? process.cwd();
  let root = realpathSync(cwd);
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
  const name = process.platform === 'win32' && !file.toLowerCase().endsWith('.exe') ? `${file}.exe` : file;
  for (const entry of pathValue.split(delimiter)) {
    const dir = process.platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!isAbsolute(dir) || inside(dir)) continue;
    try {
      const candidate = realpathSync(join(dir, name));
      if (inside(candidate) || !statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next external PATH entry. */ }
  }
  throw new Error(`Executable must resolve outside the analyzed repository: ${file}`);
}
