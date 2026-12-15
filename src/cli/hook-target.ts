/**
 * Where a hook payload points, read with Node built-ins only (change: add-first-touch-file-briefing).
 *
 * Shared by `openlore hook` and the `after-read` fast entry (`hook-read.ts`), which must decide a
 * repeat touch before it loads the CLI.
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { openloreProjectRoot } from '../utils/project-root.js';

/** The longest payload path that is resolved, in characters. */
const MAX_PAYLOAD_PATH_CHARS = 4096;

/**
 * A payload path as a root-relative path with forward slashes, or `undefined` when it is outside
 * the repository. The file need not exist yet (a `Write` of a new file).
 */
export function repoPath(root: string, file: string): string | undefined {
  // No file has a longer path (Linux PATH_MAX). The walk below costs one call per path segment,
  // and a payload path is untrusted: a 400,000-character path took 65 s.
  if (file.length > MAX_PAYLOAD_PATH_CHARS) return undefined;
  // A file not written yet resolves through its nearest existing parent.
  const real = (p: string): string => {
    try { return realpathSync(p); } catch {
      const parent = dirname(p);
      return parent === p ? p : join(real(parent), basename(p));
    }
  };
  const abs = real(isAbsolute(file) ? file : resolve(root, file));
  const rel = relative(real(root), abs);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

/** The file a `Read` tool call reads: its OpenLore root, session, and root-relative path. */
export interface ReadTarget { root: string; sessionId: string; file: string }

/**
 * The target of a Claude Code `Read` payload, or undefined when it has none OpenLore can brief: no
 * session id (a briefing is once per session), another tool, no file, no OpenLore project, or a
 * file outside the project.
 */
export function readTarget(raw: string, cwd = process.cwd()): ReadTarget | undefined {
  let p: Record<string, unknown>;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object') return undefined;
    p = v as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof p.session_id !== 'string' || !p.session_id) return undefined;
  if (p.tool_name !== undefined && p.tool_name !== 'Read') return undefined;
  const input = p.tool_input && typeof p.tool_input === 'object' ? (p.tool_input as Record<string, unknown>) : {};
  const path = input.file_path;
  if (typeof path !== 'string' || !path) return undefined;
  const start = resolve(typeof p.cwd === 'string' && p.cwd ? p.cwd : cwd);
  const root = openloreProjectRoot(start) ?? openloreProjectRoot(dirname(resolve(start, path)));
  if (!root) return undefined;
  const file = repoPath(root, resolve(start, path));
  return file ? { root, sessionId: p.session_id, file } : undefined;
}
