/**
 * Call-site usage profiles for the handlers that serve them (change: add-call-site-usage-profile).
 *
 * `orient` attaches a profile to each function it names. `blast_radius` attaches one to a changed
 * function whose parameter list differs from the merge-base, and checks each call site that was
 * read against the new list by argument count. The counting itself is in
 * `analyzer/call-site-profile.ts`; this module binds it to the cached index and to git.
 */

import { CallGraphBuilder, serializeCallGraph } from '../../analyzer/call-graph.js';
import type { FunctionCallArity, FunctionNode, SerializedCallGraph } from '../../analyzer/call-graph-types.js';
import { isShortenedSignature } from '../../analyzer/call-graph-extract.js';
import {
  CALL_PROFILE_LANGUAGES,
  CallProfileSession,
  type CallProfile,
  type CallProfileLimits,
} from '../../analyzer/call-site-profile.js';
import { parseSignature, type ParsedSignature } from '../../analyzer/public-surface.js';
import { getRepoPrefix } from '../../drift/git-diff.js';
import { execFileGit } from '../../../utils/git-exec.js';
import { gitPathArgs } from '../../../utils/git-args.js';
import { readFileConfined } from '../../../utils/path-confinement.js';
import { emittedText } from '../generated-file-guard.js';
import { diffBaseCommit, readBase } from '../symbol-changed-set.js';
import type { CachedContext } from './utils.js';

/**
 * The read budget of one `orient` answer. Parsing is the cost (measured: about 250 ms for 1 MiB of
 * TypeScript), and a description of how a function is called does not need every caller: the
 * sites past the budget are counted as not read. The file and byte limits are the ones meant to
 * bind, so the same index gives the same counts; the clock is a guard for a loaded machine.
 */
export const ORIENT_CALL_PROFILE_LIMITS: CallProfileLimits = { maxFiles: 16, maxBytes: 384 * 1024, maxMs: 600 };

/**
 * The read budget on the prompt-submitted path: that moment has seconds in all, and the block it
 * prints has room for a line or two.
 */
export const LEAN_CALL_PROFILE_LIMITS: CallProfileLimits = { maxFiles: 8, maxBytes: 192 * 1024, maxMs: 300 };

/**
 * A profiling session over the cached index, or undefined when the index has no edge store: with
 * no content hashes nothing can say a call site still reads as it did when it was indexed.
 */
export function openCallProfileSession(
  absDir: string,
  ctx: Pick<CachedContext, 'edgeStore' | 'callGraph'> | null | undefined,
  limits?: CallProfileLimits,
): CallProfileSession | undefined {
  const store = ctx?.edgeStore;
  if (!store) return undefined;
  return new CallProfileSession(absDir, {
    getCallers: id => store.getCallers(id),
    getNode: id => store.getNode(id),
    getFileHash: file => store.getFileHash(file),
    isFileStale: file => store.isFileStale(file),
  }, {
    ambiguousSites: (ctx.callGraph as SerializedCallGraph | undefined)?.ambiguousSites,
    screen: emittedText,
    ...(limits ? { limits } : {}),
  });
}

/** Files whose two revisions are parsed for one briefing. */
const MAX_SIGNATURE_FILES = 6;
/** Bytes of one revision of one file. */
const MAX_SIGNATURE_FILE_BYTES = 256 * 1024;
/** Call sites listed under `breaks`; the total stays exact past it. */
export const MAX_BREAKS_LISTED = 5;

/** A parameter list as both revisions state it. */
export interface ParameterList {
  /** Parameter names in order, `?` for optional or defaulted and `...` for variadic. Absent when the names could not be read. */
  names?: string[];
  /** Arguments a call must pass, and may pass at most. Absent where the language declares neither (JavaScript). */
  required?: number;
  total?: number;
  /** A `...rest`, `*args` or `**kwargs` parameter takes any further arguments. */
  variadic?: true;
}

/** Call sites of a changed function, checked against its new parameter list by argument count. */
export interface CallerArityCheck {
  /** Call sites whose argument count fit the old list and does not fit the new one. */
  breaks: Array<{ file: string; line: number; detail: string }>;
  /** Total such call sites, when more were found than `breaks` lists. */
  breaksTotal?: number;
  /** Call sites whose argument count fits the new list. Types are not checked. */
  fits: number;
  /** Call sites not checked: not read, a spread argument, or a count that did not fit the old list either. */
  unchecked: number;
  /** Why no call site was checked, when the declaration itself rules it out. */
  reason?: string;
}

/** A changed function whose parameter list differs from the merge-base. */
export interface SignatureChange {
  symbol: string;
  file: string;
  before: ParameterList;
  after: ParameterList;
  /** How the repository calls it. Absent below the evidence floor. */
  callProfile?: CallProfile;
  callers: CallerArityCheck;
}

const PARAM_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

/** The parameter names of a parsed signature, or undefined when any is not a plain name. */
function parameterNames(parsed: ParsedSignature | undefined): string[] | undefined {
  if (!parsed || parsed.confidence === 'unparsed') return undefined;
  const out: string[] = [];
  for (const p of parsed.params) {
    if (!PARAM_NAME.test(p.name) || emittedText(p.name) !== p.name) return undefined;
    out.push(`${p.rest ? '...' : ''}${p.name}${p.optional && !p.rest ? '?' : ''}`);
  }
  return out;
}

/** One revision's parameter list: the AST arity where the language has one, the names where they parse. */
function parameterList(node: FunctionNode, language: string): ParameterList {
  const a = node.callArity;
  const parsed = node.signature !== undefined && !isShortenedSignature(node.signature)
    ? parseSignature(node.signature, language) : undefined;
  let names = parameterNames(parsed);
  // The stored signature is cut at the first brace, which is wrong for a destructured or
  // object-typed parameter. Where the AST states the arity, names that disagree with it are dropped.
  if (names && a && names.length !== a.total + a.implicitReceiverCount + (a.variadicParameterCount ?? (a.variadic ? 1 : 0))) names = undefined;
  return {
    ...(names ? { names } : {}),
    ...(a ? { required: a.required, total: a.total, ...(a.variadic ? { variadic: true as const } : {}) } : {}),
  };
}

const arityKey = (a: FunctionCallArity): string =>
  [a.required, a.total, a.variadic, a.variadicParameterCount ?? 0, a.hasOptionalOrDefault, a.implicitReceiverCount, a.overloaded === true].join(':');

/**
 * Whether the two parameter lists differ, or undefined when neither the arity nor the names could
 * be compared on both sides.
 */
function listsDiffer(before: FunctionNode, after: FunctionNode, b: ParameterList, h: ParameterList): boolean | undefined {
  if (before.callArity && after.callArity && arityKey(before.callArity) !== arityKey(after.callArity)) return true;
  if (b.names && h.names) return b.names.join(',') !== h.names.join(',');
  if (before.callArity && after.callArity) return false;
  return before.signature === after.signature ? false : undefined;
}

/**
 * `required`/`total`, when the declaration states the argument count a caller must pass.
 *
 * A Python decorator can replace the function with one that takes other arguments (an injected
 * dependency, a CLI command), so a decorated function states no count here. `@staticmethod` and
 * `@classmethod` keep the list, and the arity already accounts for them.
 */
function exactArity(node: FunctionNode, language: string): { required: number; total: number } | undefined {
  const a = node.callArity;
  if (!a || a.overloaded || a.variadic || a.hasOptionalOrDefault) return undefined;
  if (language === 'Python') {
    if (node.signature === undefined) return undefined;
    const decorators = node.signature.split(/\bdef\b/)[0].match(/@[^\s(]+/g) ?? [];
    if (decorators.some(d => d !== '@staticmethod' && d !== '@classmethod')) return undefined;
  }
  return { required: a.required, total: a.total };
}

/** Whether a call site is in the callee's language: only there does its compiler or runtime hold the count. */
function sameLanguageSite(file: string, language: string): boolean {
  return language === 'Python' ? /\.pyi?$/i.test(file)
    : language === 'TypeScript' ? /\.(?:[cm]?ts|tsx)$/i.test(file)
    : false;
}

/** The single declaration of `id` in a one-file graph, or undefined when there is none or several. */
function declarationOf(graph: SerializedCallGraph, id: string): FunctionNode | undefined {
  const found = graph.nodes.filter(n => n.id === id && !n.isExternal);
  return found.length === 1 ? found[0] : undefined;
}

/** Whether git holds the object `spec` names. False on any failure. */
async function gitHas(absDir: string, spec: string): Promise<boolean> {
  if (spec.startsWith('-')) return false;
  try {
    await execFileGit('git', gitPathArgs('cat-file', '-e', spec), { cwd: absDir, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function graphOf(path: string, content: string, language: string): Promise<SerializedCallGraph | undefined> {
  try {
    return serializeCallGraph(await new CallGraphBuilder().build([{ path, content, language }]));
  } catch {
    return undefined;
  }
}

/**
 * The changed functions whose parameter list differs from the merge-base, each with how the
 * repository calls it and which call sites the new list breaks.
 *
 * Both revisions of a file are parsed the same way (one `CallGraphBuilder` build each). A call
 * site breaks only when syntax proves it: both declarations state an exact argument count, the
 * site was read from an unchanged file, its count is exact, it fit the old list, and it does not
 * fit the new one. Anything else is unchecked, never a break and never a fit.
 *
 * `note` names what was not assessed: files past {@link MAX_SIGNATURE_FILES}, a revision that
 * could not be read, a parameter list that could not be compared. Never throws.
 */
export async function signatureChangesFor(
  absDir: string,
  baseRef: string,
  seeds: readonly FunctionNode[],
  ctx: Pick<CachedContext, 'edgeStore' | 'callGraph'> | null | undefined,
): Promise<{ changes: SignatureChange[]; note?: string }> {
  try {
    const session = openCallProfileSession(absDir, ctx);
    const store = ctx?.edgeStore;
    if (!session || !store) return { changes: [] };

    // Only a function something calls: a parameter list nothing passes arguments to breaks no caller.
    const byFile = new Map<string, FunctionNode[]>();
    for (const seed of seeds) {
      if (!CALL_PROFILE_LANGUAGES.has(seed.language)) continue;
      if (!store.getCallers(seed.id).some(e => e.kind === undefined || e.kind === 'calls')) continue;
      (byFile.get(seed.filePath) ?? byFile.set(seed.filePath, []).get(seed.filePath)!).push(seed);
    }
    if (byFile.size === 0) return { changes: [] };

    const gaps: string[] = [];
    const files = [...byFile.keys()].sort();
    if (files.length > MAX_SIGNATURE_FILES) {
      const skipped = files.slice(MAX_SIGNATURE_FILES).reduce((n, f) => n + byFile.get(f)!.length, 0);
      gaps.push(`${skipped} changed function(s) in ${files.length - MAX_SIGNATURE_FILES} file(s) past the first ${MAX_SIGNATURE_FILES}`);
    }
    const prefix = (await getRepoPrefix(absDir)) ?? '';
    const commit = await diffBaseCommit(absDir, baseRef);
    if (!await gitHas(absDir, `${commit}^{commit}`)) {
      return { changes: [], note: 'Parameter-list changes could not be assessed: the base revision could not be read.' };
    }

    const changes: SignatureChange[] = [];
    let unread = 0;
    let uncompared = 0;
    for (const file of files.slice(0, MAX_SIGNATURE_FILES)) {
      const fileSeeds = byFile.get(file)!;
      const language = fileSeeds[0].language;
      const baseKey = `${commit}:${prefix}${file}`;
      const baseText = await readBase(absDir, baseKey);
      if (baseText === undefined) {
        // Absent at the base: the file is new, and a new function has no earlier parameter list.
        // Present and not read (too large, a git failure) is a gap, never "new".
        if (await gitHas(absDir, baseKey)) unread += fileSeeds.length;
        continue;
      }
      const headText = await readFileConfined(absDir, file, MAX_SIGNATURE_FILE_BYTES).catch(() => undefined);
      if (headText === undefined || baseText.length > MAX_SIGNATURE_FILE_BYTES) { unread += fileSeeds.length; continue; }
      if (headText === baseText) continue;
      const [baseGraph, headGraph] = [await graphOf(file, baseText, language), await graphOf(file, headText, language)];
      if (!baseGraph || !headGraph) { unread += fileSeeds.length; continue; }

      for (const seed of fileSeeds) {
        const before = declarationOf(baseGraph, seed.id);
        const after = declarationOf(headGraph, seed.id);
        // Absent on one side: added or removed, which is not a changed parameter list.
        if (!before || !after) continue;
        const b = parameterList(before, language);
        const h = parameterList(after, language);
        const differ = listsDiffer(before, after, b, h);
        if (differ === undefined) { uncompared++; continue; }
        if (!differ) continue;

        const { profile, shapes, excluded } = await session.profile({ id: seed.id, name: seed.name }, { readBelowFloor: true });
        const notRead = Object.values(excluded).reduce((n, x) => n + (x ?? 0), 0);
        const oldArity = exactArity(before, language);
        const newArity = exactArity(after, language);
        const callers: CallerArityCheck = { breaks: [], fits: 0, unchecked: notRead };
        if (!oldArity || !newArity) {
          callers.unchecked += shapes.length;
          callers.reason = 'The old or the new declaration states no exact argument count (an overload, a variadic, an optional or defaulted parameter, a Python decorator, or JavaScript), so no call site was checked against it.';
        } else {
          const takes = newArity.required === newArity.total ? `${newArity.total}` : `${newArity.required}-${newArity.total}`;
          const breaks: CallerArityCheck['breaks'] = [];
          for (const s of shapes) {
            // A spread, a count the old list did not accept either, or a caller in another language
            // (a JavaScript file may pass a TypeScript function any count): nothing is proven about it.
            if (s.argCount === undefined || s.argCount < oldArity.required || s.argCount > oldArity.total || !sameLanguageSite(s.file, language)) { callers.unchecked++; continue; }
            if (s.argCount >= newArity.required && s.argCount <= newArity.total) { callers.fits++; continue; }
            breaks.push({ file: s.file, line: s.line, detail: `passes ${s.argCount} argument(s); the new parameter list takes ${takes}` });
          }
          callers.breaks = breaks.slice(0, MAX_BREAKS_LISTED);
          if (breaks.length > MAX_BREAKS_LISTED) callers.breaksTotal = breaks.length;
        }
        changes.push({ symbol: seed.name, file, before: b, after: h, ...(profile ? { callProfile: profile } : {}), callers });
      }
    }
    if (unread > 0) gaps.push(`${unread} changed function(s) whose file could not be read at both revisions`);
    if (uncompared > 0) gaps.push(`${uncompared} changed function(s) whose parameter list could not be compared`);
    return {
      changes,
      ...(gaps.length ? { note: `Parameter-list changes were not assessed for ${gaps.join('; ')}.` } : {}),
    };
  } catch {
    // The error text may quote a path or source: it is not echoed.
    return { changes: [], note: 'Parameter-list changes could not be assessed: the comparison failed.' };
  }
}
