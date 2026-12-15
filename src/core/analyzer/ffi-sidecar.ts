/**
 * Read and write `ffi-bindings.json` (change: add-ffi-boundary-edges), for the two incremental
 * writers: the file watcher and the scoped shard rebuild. `analyze` always writes the file, even
 * with no binding; so an ABSENT file means an index built before it, and `present: false` tells the
 * caller to join nothing rather than join against a partial set.
 */

import { join } from 'node:path';
import { ARTIFACT_FFI_BINDINGS } from '../../constants.js';
import { atomicWriteFile } from '../decisions/atomic-store.js';
import { readArtifactBounded } from '../../utils/bounded-artifact-read.js';
import { buildFfiReport, parseFfiReport, type FileFfiFacts } from './ffi-bindings.js';
import { outputWriteRoot } from '../../utils/path-confinement.js';

/** The binding facts by file, and whether the index has a binding file at all. Never throws. */
export async function loadFfiSidecar(outputPath: string): Promise<{ facts: Map<string, FileFfiFacts>; present: boolean; text: string | null }> {
  const facts = new Map<string, FileFfiFacts>();
  try {
    const read = await readArtifactBounded(join(outputPath, ARTIFACT_FFI_BINDINGS));
    const report = read ? parseFfiReport(read.text) : undefined;
    if (!read || !report) return { facts, present: false, text: read?.text ?? null };
    for (const f of report.files) facts.set(f.file, { bindings: f.bindings, unresolved: f.unresolved, ...(f.pyModules ? { pyModules: f.pyModules } : {}), ...(f.abiExports ? { abiExports: f.abiExports } : {}) });
    return { facts, present: true, text: read.text };
  } catch {
    return { facts, present: false, text: null };
  }
}

/** Write the facts back, unless the text is `previous`. Returns the text on disk. Never throws. */
export async function saveFfiSidecar(outputPath: string, facts: ReadonlyMap<string, FileFfiFacts>, previous?: string | null): Promise<string | null> {
  const text = JSON.stringify(buildFfiReport(facts));
  if (text === previous) return text;
  try {
    await atomicWriteFile(outputWriteRoot(outputPath), join(outputPath, ARTIFACT_FFI_BINDINGS), text);
    return text;
  } catch {
    return previous ?? null;
  }
}
