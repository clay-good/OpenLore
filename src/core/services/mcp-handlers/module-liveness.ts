/**
 * When module code runs (change: record-every-call-site).
 *
 * A call outside every named function belongs to its file's module caller. Module code runs when its
 * file is loaded, so the module caller is a liveness seed when the file is shown to be loaded:
 *   - the file is a test file;
 *   - a configuration invokes the file (external wiring);
 *   - a live function sits in the file (the file ran to define it);
 *   - a loaded file imports the file (directly or through files with no function, like a barrel).
 * The last two grow with the live set, so the seeds are added in rounds until none is added.
 *
 * Module code whose loading is not shown is not a seed, and is not proof of death either: a function
 * reached only through it is reported here as unproven, so a caller can say "not assessed" instead
 * of "dead".
 */
import { isModuleCaller } from '../../analyzer/call-graph-types.js';
import type { CallEdge, FunctionNode } from '../../analyzer/call-graph.js';

/** A repository-relative path in one spelling: forward slashes, no leading slash. */
const norm = (p: string): string => p.replaceAll('\\', '/').replace(/^\/+/, '');

export interface ModuleLivenessInput {
  /** Every node of the graph (module callers included). */
  nodes: readonly FunctionNode[];
  /** The ordinary liveness seeds (code nodes only). */
  seedIds: readonly string[];
  /** Forward reach from a set of seeds, under the caller's edge filter. */
  reach: (seedIds: string[]) => Set<string>;
  /** The call edges (used only to name the module code that calls an unproven node directly). */
  edges: readonly CallEdge[];
  /** Whether a configuration invokes the file. */
  isWiredFile: (filePath: string) => boolean;
  /** Forward import adjacency (file → the files it imports), or null when it was not read. */
  imports: ReadonlyMap<string, readonly string[]> | null;
}

export interface ModuleLiveness {
  /** Every live node id: the reach of the ordinary seeds and of the loaded module code. */
  live: Set<string>;
  /** Module callers whose file was shown to be loaded. */
  loadedModuleIds: string[];
  /**
   * Nodes reached only through module code whose loading is not shown → the file whose module code
   * calls it directly, or null when it is reached further down.
   */
  unproven: Map<string, string | null>;
  /**
   * Every node module code whose loading is not shown reaches, live or not. Removing a live caller
   * does not make such a node dead: that module code may still call it.
   */
  reachedByUnloaded: Set<string>;
}

export function moduleLiveness(input: ModuleLivenessInput): ModuleLiveness {
  const modules = input.nodes.filter(n => !n.isExternal && isModuleCaller(n));
  const live = input.reach([...input.seedIds]);
  if (modules.length === 0) return { live, loadedModuleIds: [], unproven: new Map<string, string | null>(), reachedByUnloaded: new Set<string>() };

  const fileOf = new Map(input.nodes.map(n => [n.id, norm(n.filePath)] as const));
  const imports = new Map<string, string[]>();
  for (const [from, tos] of input.imports ?? []) imports.set(norm(from), tos.map(norm));
  // A loaded file loads every file it imports, whether or not that file holds a function: a barrel
  // or a constants file passes loading on.
  const loadedFiles = new Set<string>();
  const load = (file: string) => {
    const stack = [file];
    while (stack.length) {
      const f = stack.pop()!;
      if (loadedFiles.has(f)) continue;
      loadedFiles.add(f);
      for (const t of imports.get(f) ?? []) if (!loadedFiles.has(t)) stack.push(t);
    }
  };
  const loadFilesOf = (ids: Iterable<string>) => { for (const id of ids) { const f = fileOf.get(id); if (f) load(f); } };
  loadFilesOf(live);
  for (const m of modules) if (m.isTest || input.isWiredFile(m.filePath)) load(norm(m.filePath));

  const loaded = new Set<string>();
  for (;;) {
    const round = modules.filter(m => !loaded.has(m.id) && loadedFiles.has(norm(m.filePath)));
    if (round.length === 0) break;
    for (const m of round) loaded.add(m.id);
    const reached = input.reach(round.map(m => m.id));
    for (const id of reached) live.add(id);
    loadFilesOf(reached);
  }

  // One walk for all of them: a walk per file would cost the graph once per file.
  const notLoaded = modules.filter(m => !loaded.has(m.id));
  const unproven = new Map<string, string | null>();
  const reachedByUnloaded = new Set<string>();
  if (notLoaded.length) {
    const directFile = new Map<string, string>();
    const notLoadedIds = new Set(notLoaded.map(m => m.id));
    for (const e of input.edges) {
      if (e.calleeId && notLoadedIds.has(e.callerId) && !directFile.has(e.calleeId)) directFile.set(e.calleeId, fileOf.get(e.callerId) ?? '');
    }
    for (const id of input.reach(notLoaded.map(m => m.id))) {
      if (notLoadedIds.has(id)) continue;
      reachedByUnloaded.add(id);
      if (!live.has(id)) unproven.set(id, directFile.get(id) || null);
    }
  }
  return { live, loadedModuleIds: [...loaded].sort(), unproven, reachedByUnloaded };
}
