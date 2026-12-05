/**
 * Is a symbol published outside this repository? (change: make-stop-quiet-and-fast, task 2.2.)
 *
 * An export whose consumers are all in this repository and all still compatible has nothing left
 * for the agent to repair — but one a package manager ships has consumers nobody here can see, so
 * it is raised to a human instead. The question is answered from the NEAREST manifest above the
 * declaring file, so a published package inside a private workspace root still counts as
 * published, and never from the repository root alone.
 *
 * Conservative by construction: when no manifest can be read, or one cannot be parsed, the symbol
 * counts as published. Saying "private" wrongly would drop a real break from the agent's and the
 * human's view; saying "published" wrongly only raises a line that is already a finding.
 */

import { dirname, join } from 'node:path';
import { readFileConfined } from '../../../utils/path-confinement.js';

/** The manifests that decide, nearest first within a directory (npm wins where both are present). */
const MANIFESTS = ['package.json', 'pyproject.toml', 'setup.py', 'Cargo.toml', 'go.mod'] as const;
type Manifest = typeof MANIFESTS[number];

/** Bytes read per manifest: a manifest larger than this is not parsed, so it does not decide. */
const MAX_MANIFEST_BYTES = 512 * 1024;

/** Why a file's symbols count as published, or as private. */
export interface PublishedVerdict {
  published: boolean;
  /** The manifest that decided (root-relative), when one did. */
  manifest?: string;
  /** The rule applied, in one short phrase. */
  reason: string;
}

/**
 * Whether `text` of manifest `kind` marks a published package.
 *
 * - npm: published unless `"private": true`.
 * - Python: published when `pyproject.toml` has a `[project]` table, or for any `setup.py`.
 * - Rust: published unless `publish = false` in `[package]`.
 * - Go: any `go.mod` is a published module.
 *
 * `undefined` means this manifest does not decide, so the search goes on upward: a `pyproject.toml`
 * that only configures tools (no `[project]`) is not a package declaration.
 */
export function manifestPublishes(kind: Manifest, text: string): boolean | undefined {
  if (kind === 'package.json') {
    try {
      const v = JSON.parse(text) as { private?: unknown };
      return v.private !== true && v.private !== 'true';
    } catch {
      // A manifest that does not parse decides nothing it can prove; it is still a package
      // declaration, so it stops the search and the conservative answer stands.
      return true;
    }
  }
  if (kind === 'setup.py') return true;
  if (kind === 'go.mod') return /^\s*module\s+\S/m.test(text) ? true : undefined;
  if (kind === 'pyproject.toml') return /^\s*\[project\]\s*$/m.test(text) ? true : undefined;
  // Cargo.toml: a package unless it opts out of publishing. `publish = ["registry"]` still
  // publishes; only the literal `false` opts out.
  if (!/^\s*\[package\]\s*$/m.test(text)) return undefined;
  return !/^\s*publish\s*=\s*false\s*(#.*)?$/m.test(text);
}

/**
 * Whether the symbols declared in `file` (root-relative) are published, by the nearest manifest at
 * or above its directory and below `root`. No readable manifest anywhere above it: published.
 */
export async function isPublished(root: string, file: string, cache?: Map<string, PublishedVerdict>): Promise<PublishedVerdict> {
  const dirs: string[] = [];
  for (let dir = dirname(file); ; ) {
    dirs.push(dir === '.' ? '' : dir);
    if (dir === '.' || dir === '' || dir === '/') break;
    const up = dirname(dir);
    // `dirname` has fixpoints (`C:\\`, `\\`, a UNC share root on Windows, and `/` everywhere):
    // without this the loop would never end and would grow `dirs` until the process died.
    if (up === dir) break;
    dir = up;
  }
  const walked: string[] = [];
  for (const dir of dirs) {
    const hit = cache?.get(dir);
    if (hit) {
      // Every directory below this one has no manifest either: the walk reached here.
      for (const d of walked) cache?.set(d, hit);
      return hit;
    }
    walked.push(dir);
    for (const kind of MANIFESTS) {
      const path = dir ? join(dir, kind) : kind;
      const text = await readFileConfined(root, path, MAX_MANIFEST_BYTES).catch(() => undefined);
      if (text === undefined) continue;
      const decided = manifestPublishes(kind, text);
      if (decided === undefined) continue;
      const verdict: PublishedVerdict = {
        published: decided,
        manifest: path,
        reason: decided ? `${path} declares a published package` : `${path} marks the package private`,
      };
      // Every directory the walk passed has no manifest of its own, so each takes this verdict:
      // the next file in the same package is then one lookup, not another walk of failed reads.
      for (const d of walked) cache?.set(d, verdict);
      return verdict;
    }
  }
  const undecided: PublishedVerdict = { published: true, reason: 'no manifest above this file could be read, so it counts as published' };
  for (const d of walked) cache?.set(d, undecided);
  return undecided;
}
