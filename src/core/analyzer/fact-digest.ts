/**
 * The per-file fact digest (change: add-incremental-early-cutoff).
 *
 * One hash over everything another file's graph records can depend on in this file, with byte
 * positions left out. When a changed file's digest equals the digest stored for its previous
 * content, the incremental update stops at that file: it rewrites the file's own records and parses
 * no dependent. Equal digests must therefore mean "every dependent would be rebuilt identically",
 * so the digest errs one way only — it may differ when nothing a dependent reads changed (no
 * cutoff, today's cost), never be equal when something did.
 *
 * Three parts, from the one parse the extraction already does:
 *
 *  - **Facts**: the file's Pass-1 extraction (`FileExtractResult`) — symbols, class membership,
 *    signatures, async flag, docstrings, deprecation markers, call sites by callee name and call
 *    type, control-flow shape, receiver fields, dynamic-dispatch registrations, HTTP calls — with
 *    every position field removed. This covers what an extractor reads out of a comment
 *    (a docstring), which the skeleton leaves out.
 *  - **Resolution reads**: `fileResolutionReads`, the exact output of the readers that build OTHER
 *    files' import bindings from this file's raw text (packages, namespaces, declared types, JS
 *    exports and imports, Python imports). These readers work on text, not the tree, so their
 *    own quirks (a comment mask, a line anchor) are captured by running them.
 *  - **Skeleton**: `computeFactSkeleton` over the parse tree — every token, the tree shape, the
 *    line breaks — for the readers that walk the tree in the cross-file passes.
 *
 * The digest alone is not the whole guard. Readers of raw text with fixed windows and anchors
 * (routes, contracts) and edges that carry another file's position (override edges) are kept
 * out by the watcher's eligibility gate (`McpWatcher.cutoffEligible`): a file that is HTTP-capable,
 * or has any synthesized, HTTP, contract, or cross-file inheritance relation, never cuts off.
 *
 * A file gets no digest — and so never cuts off — when its extraction was not clean: no extractor,
 * no single native tree (an unreliable WASM parse), a parse error, an encoding fallback, a budget
 * overrun, or an HTTP degradation. Nor does a file whose code is extracted out of markup (HTML, a
 * Vue/Svelte/Astro script container): the extractor sees the markup blanked to whitespace, so a
 * markup edit would look like a layout edit.
 *
 * Every digest includes {@link FACT_DIGEST_VERSION} and the extractor stamp, so a digest from a
 * different algorithm or a different extractor is never equal to a current one.
 */

import { createHash } from 'node:crypto';
import type { FileExtractResult } from './call-graph-types.js';
import { SCRIPT_CONTAINER_FORMATS } from './language-detection.js';
import { scriptContainerFormat } from './sfc-script-extractor.js';
import { fileResolutionReads } from './import-resolver-bridge.js';

/**
 * Version of this digest algorithm. Bump it whenever the digest's input changes; the edge store
 * returns no stored digest of another version, so old digests are never compared.
 */
export const FACT_DIGEST_VERSION = 1;

/**
 * Keys that hold a byte or line position. Removed at every depth of the facts, so a comment
 * inserted above a symbol changes no fact. Plain call edges address a file's symbols by id and
 * name, never by position; the one edge kind that copies a position across files (an override
 * edge) is excluded by the watcher's eligibility gate.
 */
const POSITION_KEYS = new Set([
  'startIndex', 'endIndex', 'startLine', 'endLine', 'line', 'lines', 'column', 'startColumn',
  'endColumn', 'offset', 'startOffset', 'endOffset', 'startByte', 'endByte', 'row',
  'startPosition', 'endPosition',
]);

/** camelCase keys ending in `Line` (`defLine`, `useLine`, `paramLine`, `useInDefLine`). */
const LINE_SUFFIX = /^[a-z][A-Za-z]*Line$/;

/** Pass-1 fields that are not facts another file reads, or are the digest's own inputs. */
const NON_FACT_FIELDS = new Set(['style', 'parseHealth', 'contentHashes', 'factSkeleton']);

/** Canonical, position-free form: sorted keys, Maps and Sets as arrays in their own order. */
function canonical(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return [...value].map(([k, v]) => [canonical(k, depth + 1), canonical(v, depth + 1)]);
  if (value instanceof Set) return [...value].map(v => canonical(v, depth + 1));
  if (Array.isArray(value)) return value.map(v => canonical(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (POSITION_KEYS.has(key) || LINE_SUFFIX.test(key)) continue;
    if (depth === 0 && NON_FACT_FIELDS.has(key)) continue;
    const v = (value as Record<string, unknown>)[key];
    if (v === undefined) continue;
    out[key] = canonical(v, depth + 1);
  }
  return out;
}

/** A file whose code is pulled out of markup — see the module comment. */
function isMarkupFile(path: string, language: string): boolean {
  return /\.html?$/i.test(path) || scriptContainerFormat(path) !== null
    || (SCRIPT_CONTAINER_FORMATS as readonly string[]).includes(language);
}

/** `value` with every position key removed at every depth, keys sorted. */
export function positionFree(value: unknown): unknown {
  return canonical(value, 1);
}

/** Why a file's extraction carries no digest, or `undefined` when it can carry one. */
function undigestable(input: { path: string; language: string; extract: FileExtractResult | undefined }): string | undefined {
  const { extract } = input;
  if (isMarkupFile(input.path, input.language)) return 'markup';
  if (!extract) return 'no-extractor';
  if (!extract.factSkeleton) return 'no-single-tree';
  if (extract.parseHealth) return 'parse-degraded';
  if (extract.httpDegradations && extract.httpDegradations.length > 0) return 'http-degraded';
  if (extract.grammarUnavailable || (extract.grammarUnavailableAll && extract.grammarUnavailableAll.length > 0)) {
    return 'grammar-unavailable';
  }
  return undefined;
}

/**
 * The fact digest of one file, from a FRESH extraction of it made with the `factSkeleton` flag
 * (before any merge step mutates the result). `undefined` when the file carries none.
 *
 * The one function both the watcher and `openlore analyze` call, so a digest stored by either is
 * comparable with a digest computed by the other.
 */
export function factDigestOf(input: {
  path: string;
  language: string;
  /** The exact text that was extracted: the resolution readers run over it. */
  content: string;
  extract: FileExtractResult | undefined;
  extractorStamp: string;
}): string | undefined {
  if (undigestable(input) !== undefined) return undefined;
  const extract = input.extract!;
  const payload = JSON.stringify({
    v: FACT_DIGEST_VERSION,
    stamp: input.extractorStamp,
    path: input.path,
    language: input.language,
    skeleton: extract.factSkeleton,
    facts: canonical(extract),
    reads: canonical(fileResolutionReads({ content: input.content, language: input.language })),
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Extract `file` once (with its skeleton) and return its fact digest. The watcher's entry point;
 * analyze takes the digest from the extraction it already runs.
 */
export async function computeFactDigest(file: { path: string; content: string; language: string }): Promise<string | undefined> {
  if (isMarkupFile(file.path, file.language)) return undefined;
  const { dispatchFileExtract } = await import('./call-graph.js');
  const { computeExtractorStamp } = await import('./pass1-fact-cache.js');
  let extract: FileExtractResult | undefined;
  try {
    extract = await dispatchFileExtract({ ...file, factSkeleton: true });
  } catch {
    return undefined;
  }
  return factDigestOf({ ...file, extract, extractorStamp: computeExtractorStamp() });
}
