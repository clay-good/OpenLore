/**
 * The state behind every answer that needs a code anchor (spec drift, mapping, spec coverage,
 * `doctor`), for a repository with no OpenSpec corpus (change: spec-framework-neutrality, task
 * 12.1). Only OpenSpec has a code anchor (`- **Implementation**:`), so such an answer is one of
 * two states, and it names the sources it looked for:
 *
 * - no source: `no spec source found (looked for: …)`, reason `no-spec-source`;
 * - a source with no anchor (Spec Kit, BMAD, ADR folders, Markdown requirements):
 *   `not assessed: source has no code anchors (found: …; looked for: …)`, reason
 *   `source-has-no-code-anchors`.
 *
 * The caller has looked for the OpenSpec corpus itself and found none; this reads the other four.
 * Test titles are not read: alone they never make a spec source (design section 3).
 */
import type { OpenLoreConfig } from '../../types/index.js';
import type { SpecSourceId } from './types.js';
import { readAdrFolders } from './adr.js';
import { readBmad } from './bmad.js';
import { readMarkdownRequirements } from './markdown-requirements.js';
import { readSpecKit } from './spec-kit.js';
import { NO_SPEC_SOURCE } from './state.js';

export const NO_CODE_ANCHORS = 'source-has-no-code-anchors' as const;

export interface AnchorOnlyState {
  reason: typeof NO_SPEC_SOURCE | typeof NO_CODE_ANCHORS;
  /** The sources present, in order. None of them has a code anchor. */
  found: SpecSourceId[];
  /** The sources checked, in order. */
  lookedFor: SpecSourceId[];
  /** The sources with a file or folder that was found and not read, in order. */
  notFullyRead: SpecSourceId[];
  /** The one sentence for a human reader. It holds source ids and no repository text. */
  text: string;
}

/** Call only when the repository has no OpenSpec corpus. Never throws for repository content. */
export async function anchorOnlyState(root: string, config: OpenLoreConfig | null): Promise<AnchorOnlyState> {
  type Presence = { present: boolean; unread: boolean };
  const of = (read: { paths: string[]; notRead: unknown[] }): Presence => ({ present: read.paths.length > 0, unread: read.notRead.length > 0 });
  // A reader that fails is a source that was looked for and not read.
  const failed = (): Presence => ({ present: false, unread: true });
  const sources: SpecSourceId[] = ['spec-kit', 'bmad', 'adr', 'markdown-requirements'];
  const reads = await Promise.all([
    readSpecKit(root).then(of, failed),
    readBmad(root).then(of, failed),
    readAdrFolders(root, config).then(r => of({ paths: r.folders, notRead: r.notRead }), failed),
    readMarkdownRequirements(root, config).then(of, failed),
  ]);
  const found = sources.filter((_, i) => reads[i].present);
  const notFullyRead = sources.filter((_, i) => reads[i].unread);
  const lookedFor: SpecSourceId[] = ['openspec', ...sources];
  const tail = `looked for: ${lookedFor.join(', ')}${notFullyRead.length ? `; not fully read: ${notFullyRead.join(', ')}` : ''}`;
  return found.length
    ? { reason: NO_CODE_ANCHORS, found, lookedFor, notFullyRead, text: `not assessed: source has no code anchors (found: ${found.join(', ')}; ${tail})` }
    : { reason: NO_SPEC_SOURCE, found, lookedFor, notFullyRead, text: `no spec source found (${tail})` };
}

/**
 * The one sentence `doctor` and `drift` use for this state. They reported one tree with opposite
 * framing (issue #884); both read the words from here, so they cannot diverge again.
 */
export function anchorOnlyStateText(state: AnchorOnlyState): string {
  return `${state.text}; code answers work in full`;
}

/** The structured fields an answer carries beside the sentence. */
export function anchorOnlyFields(state: AnchorOnlyState): { reason: AnchorOnlyState['reason']; lookedFor: string[]; specSources?: { found: string[]; lookedFor: string[] } } {
  return {
    reason: state.reason,
    lookedFor: [...state.lookedFor],
    ...(state.found.length ? { specSources: { found: [...state.found], lookedFor: [...state.lookedFor] } } : {}),
  };
}
