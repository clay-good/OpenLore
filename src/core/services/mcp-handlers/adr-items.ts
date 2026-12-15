/**
 * ADR items as the handlers serve them (change: spec-framework-neutrality, task 8.2).
 *
 * `orient` and `search_specs` list the ADRs whose title or decision text holds a word of the query;
 * `verify_claim` `decision-governed` lists the ADRs that name the symbol. An ADR file has no code
 * anchor, so an item here is written intent that was found, never a record that governs code.
 *
 * ADR text is repository content: every string is screened before it is served, and a folder or
 * file that was found and not read is named in `notAssessed` with the reason.
 */
import { readAdrFolders, type AdrReadResult, type AdrRecord } from '../../spec-sources/adr.js';
import { SPEC_SOURCE_ADAPTERS } from '../../spec-sources/index.js';
import { emittedText } from '../generated-file-guard.js';
import { readOpenLoreConfig } from '../config-manager.js';
import { queryTerms } from './memory-ranking.js';
import { tokenize } from '../../analyzer/bm25-tokenizer.js';
import type { OpenLoreConfig } from '../../../types/index.js';

/** What `decision-governed` says about an ADR that names the symbol. */
export const ADR_NOT_ANCHORED = 'found in ADR folder, not anchored';

/** The shortest symbol name looked for in ADR text: a shorter one matches ordinary words. */
const ADR_MENTION_MIN_CHARS = 3;

export interface AdrItem {
  id: string;
  title: string;
  /** As written in the ADR. Absent when the ADR states none or is not in MADR or Nygard shape. */
  status?: string;
  /** The first paragraph of the decision section. Absent for the same reasons. */
  decision?: string;
  file: string;
  /** 1-based line of the title. */
  line: number;
  decisionLine?: number;
  shape: AdrRecord['shape'];
  /** The query words found in the title or the decision text. */
  matchedTerms: string[];
}

export interface AdrNotAssessed {
  source: 'adr';
  file?: string;
  reason: string;
}

/** Every spec source that has an adapter, in order: what `orient` and `search_specs` look for. */
export function specSourcesLookedFor(): string[] {
  return SPEC_SOURCE_ADAPTERS.map(a => a.id);
}

/**
 * The ADR folders of a repository. `config` is the caller's already-read configuration; without it
 * the configuration is read here. A failure to read anything is one named entry, never a throw.
 */
export async function loadAdrFolders(root: string, options: { mention?: string; config?: OpenLoreConfig | null } = {}): Promise<AdrReadResult> {
  // An unreadable configuration still leaves the default folders to read.
  const config = options.config !== undefined ? options.config : await readOpenLoreConfig(root).catch(() => null);
  try {
    return await readAdrFolders(root, config, options.mention ? { mention: options.mention } : {});
  } catch {
    return { folders: [], records: [], notRead: [{ file: 'docs/adr', reason: 'the ADR folders could not be read' }] };
  }
}

export function adrNotAssessed(read: AdrReadResult): AdrNotAssessed[] {
  return read.notRead.map(n => ({ source: 'adr' as const, file: emittedText(n.file), reason: n.reason }));
}

/**
 * The records with at least one query word in the title or decision text: most words first, then by
 * path. `total` is the count before `limit`.
 */
export function matchAdrRecords(records: readonly AdrRecord[], query: string, limit: number): { items: AdrItem[]; total: number } {
  const terms = queryTerms(query);
  if (!terms.length) return { items: [], total: 0 };
  const matched: Array<{ record: AdrRecord; terms: string[] }> = [];
  for (const record of records) {
    // Whole words and their identifier parts: `PostgreSQL` answers both `postgresql` and `sql`.
    const words = new Set(tokenize(`${record.title} ${record.decision ?? ''}`));
    const hit = terms.filter(t => words.has(t));
    if (hit.length) matched.push({ record, terms: hit });
  }
  matched.sort((a, b) => b.terms.length - a.terms.length || (a.record.file < b.record.file ? -1 : a.record.file > b.record.file ? 1 : 0));
  const items = matched.slice(0, Math.max(0, limit)).map(({ record, terms: hit }): AdrItem => ({
    id: emittedText(record.id),
    title: emittedText(record.title),
    ...(record.status !== undefined ? { status: emittedText(record.status) } : {}),
    ...(record.decision !== undefined ? { decision: emittedText(record.decision) } : {}),
    file: emittedText(record.file),
    line: record.titleLine,
    ...(record.decisionLine !== undefined ? { decisionLine: record.decisionLine } : {}),
    shape: record.shape,
    matchedTerms: hit,
  }));
  return { items, total: matched.length };
}

export interface AdrMention {
  kind: 'adr';
  id: string;
  why: typeof ADR_NOT_ANCHORED;
  file: string;
  /** 1-based line of the first mention. */
  line: number;
}

/** How many ADR mentions `decision-governed` lists; the count of all of them is always stated. */
const ADR_MENTION_LIST_LIMIT = 10;

/**
 * The ADRs whose text names `symbol` as a whole identifier. Null when the repository has no ADR
 * folder, so a repository without one gets the answer it got before.
 */
export async function adrMentions(root: string, symbol: string): Promise<{ mentions: AdrMention[]; total: number; notAssessed: AdrNotAssessed[] } | null> {
  const searchable = symbol.length >= ADR_MENTION_MIN_CHARS;
  const read = await loadAdrFolders(root, searchable ? { mention: symbol } : {});
  if (!read.folders.length && !read.notRead.length) return null;
  const notAssessed = adrNotAssessed(read);
  if (!searchable && read.records.length) {
    notAssessed.push({ source: 'adr', reason: `symbol name shorter than ${ADR_MENTION_MIN_CHARS} characters: ADR text not searched` });
  }
  const hits = read.records.filter(r => r.mentionLine !== undefined);
  const mentions = hits.slice(0, ADR_MENTION_LIST_LIMIT).map((r): AdrMention => ({
    kind: 'adr', id: emittedText(r.id), why: ADR_NOT_ANCHORED, file: emittedText(r.file), line: r.mentionLine!,
  }));
  return { mentions, total: hits.length, notAssessed };
}
