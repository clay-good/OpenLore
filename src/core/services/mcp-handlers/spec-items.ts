/**
 * Items of the spec sources that have no code anchor and no folder index, as the handlers serve
 * them (change: spec-framework-neutrality, groups 6, 7 and 9): Spec Kit, BMAD, plain Markdown
 * requirements, and test titles.
 *
 * `orient` and `search_specs` list the items whose text holds a word of the query, in `specItems`,
 * beside the OpenSpec results and the ADR items and never mixed into them. An item is written
 * intent that was found at a file and line. It is never a record that governs code, and a test
 * title is a name, not a statement that the code does it.
 *
 * Test titles are the weakest form of intent. They are read only when the repository has no
 * OpenSpec corpus, and they alone never make a spec source "found" (design section 3).
 *
 * All of this text is repository content: every string is screened before it is served, and what
 * was found and not read is named in `notAssessed` with the reason.
 */
import { SPEC_SOURCE_ADAPTERS, SPEC_SOURCE_ORDER, withoutTestsAlone } from '../../spec-sources/index.js';
import { readSpecKit } from '../../spec-sources/spec-kit.js';
import { readBmad } from '../../spec-sources/bmad.js';
import { readMarkdownRequirements } from '../../spec-sources/markdown-requirements.js';
import { readTestIntent } from '../../spec-sources/tests.js';
import { trackedFiles } from '../../spec-sources/tracked-files.js';
import type { SourceRead } from '../../spec-sources/bounded-reader.js';
import type { SpecItem, SpecItemKind, SpecSourceId } from '../../spec-sources/types.js';
import { emittedText } from '../generated-file-guard.js';
import { queryTerms } from './memory-ranking.js';
import { tokenize } from '../../analyzer/bm25-tokenizer.js';
import type { OpenLoreConfig } from '../../../types/index.js';

export interface ServedSpecItem {
  source: SpecSourceId;
  kind: SpecItemKind;
  id: string;
  text: string;
  file: string;
  /** 1-based. */
  line: number;
  /** The query words found in the text. */
  matchedTerms: string[];
}

export interface SourceNotAssessed {
  source: SpecSourceId;
  file?: string;
  reason: string;
}

export interface IntentSources {
  /** The sources present among Spec Kit, BMAD, Markdown requirements and tests, in order. */
  found: SpecSourceId[];
  /** The sources that were read in this call, in order. */
  lookedFor: SpecSourceId[];
  items: Array<{ source: SpecSourceId; item: SpecItem }>;
  notAssessed: SourceNotAssessed[];
}

const EMPTY: SourceRead = { paths: [], items: [], notRead: [] };

/**
 * Spec Kit, BMAD and Markdown requirements, and test titles when the repository has no OpenSpec
 * corpus. A source that fails to read is one named entry, never a throw.
 */
export async function loadIntentSources(root: string, config: OpenLoreConfig | null, hasOpenSpec: boolean): Promise<IntentSources> {
  const failed = (source: SpecSourceId) => (): SourceRead => ({ paths: [], items: [], notRead: [{ file: '.', reason: `the ${source} source could not be read` }] });
  // One `git ls-files` for the two sources that read tracked files.
  const tracked = trackedFiles(root);
  const reads: Array<[SpecSourceId, Promise<SourceRead>]> = [
    ['spec-kit', readSpecKit(root).catch(failed('spec-kit'))],
    ['bmad', readBmad(root).catch(failed('bmad'))],
    ['markdown-requirements', tracked.then(t => readMarkdownRequirements(root, config, t)).catch(failed('markdown-requirements'))],
    ['tests', hasOpenSpec ? Promise.resolve(EMPTY) : tracked.then(t => readTestIntent(root, t)).catch(failed('tests'))],
  ];
  const result: IntentSources = { found: [], lookedFor: [], items: [], notAssessed: [] };
  for (const [source, pending] of reads) {
    const read = await pending;
    if (source !== 'tests' || !hasOpenSpec) result.lookedFor.push(source);
    if (read.paths.length) result.found.push(source);
    for (const item of read.items) result.items.push({ source, item });
    for (const n of read.notRead) result.notAssessed.push({ source, file: emittedText(n.file), reason: n.reason });
  }
  return result;
}

/**
 * The `specSources` field: what was found and what was looked for, in the fixed source order. The
 * caller has looked for OpenSpec and the ADR folders itself.
 */
export function specSourcesState(hasOpenSpec: boolean, adrFound: boolean, intent: IntentSources): { found: SpecSourceId[]; lookedFor: SpecSourceId[] } {
  const found = new Set<SpecSourceId>([...(hasOpenSpec ? ['openspec' as const] : []), ...(adrFound ? ['adr' as const] : []), ...intent.found]);
  const lookedFor = new Set<SpecSourceId>(['openspec', 'adr', ...intent.lookedFor]);
  const registered = new Set(SPEC_SOURCE_ADAPTERS.map(a => a.id));
  return {
    found: withoutTestsAlone(SPEC_SOURCE_ORDER.filter(id => found.has(id))),
    lookedFor: SPEC_SOURCE_ORDER.filter(id => lookedFor.has(id) && registered.has(id)),
  };
}

/** The words of an item's text. Kept for as long as the item is: items come from a parsed-file cache. */
const itemWords = new WeakMap<SpecItem, Set<string>>();

function wordsOf(item: SpecItem): Set<string> {
  let words = itemWords.get(item);
  if (!words) { words = new Set(tokenize(item.text)); itemWords.set(item, words); }
  return words;
}

/**
 * The items with at least one query word in their text: most words first, then in source order,
 * then by path and line. `total` is the count before `limit`.
 */
export function matchSpecItems(items: IntentSources['items'], query: string, limit: number): { items: ServedSpecItem[]; total: number } {
  const terms = queryTerms(query);
  if (!terms.length) return { items: [], total: 0 };
  const matched: Array<{ source: SpecSourceId; item: SpecItem; terms: string[]; order: number }> = [];
  for (const [order, { source, item }] of items.entries()) {
    const words = wordsOf(item);
    const hit = terms.filter(t => words.has(t));
    if (hit.length) matched.push({ source, item, terms: hit, order });
  }
  // `items` is already in source order, then path order, then line order.
  matched.sort((a, b) => b.terms.length - a.terms.length || a.order - b.order);
  return {
    items: matched.slice(0, Math.max(0, limit)).map(({ source, item, terms: hit }): ServedSpecItem => ({
      source, kind: item.kind, id: emittedText(item.id), text: emittedText(item.text), file: emittedText(item.file), line: item.line, matchedTerms: hit,
    })),
    total: matched.length,
  };
}
