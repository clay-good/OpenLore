/**
 * Ownership evidence for a diff (change: add-codeowners-ownership-evidence).
 *
 * Joins the declared owners (`analyzer/codeowners.ts`) with the files a diff changes and the files
 * of the callers it affects. Names and counts only, no score. Pure: the caller loads the file.
 *
 * A file whose owner could not be resolved with certainty is counted in `unassessedFiles`. It is
 * never listed as uncovered, and it raises no finding.
 */

import { CODEOWNERS_LOCATIONS, resolveOwners, type Codeowners, type OwnerResolution, type WorkBudget } from '../analyzer/codeowners.js';
import { screenServedText, WITHHELD_SERVED_TEXT } from './served-content.js';
import type { ClassifiedFinding, GovernanceFinding } from './mcp-handlers/enforcement-policy.js';

/** Matcher steps one briefing may spend; a file reached after that is not assessed. */
export const OWNERSHIP_WORK_BUDGET = 2_000_000;
const MAX_OWNERS = 20;
const MAX_LISTED = 20;

export interface OwnershipEvidence {
  /** `no-codeowners` is a state of the repository, not a gap: nothing was there to read. */
  status: 'assessed' | 'no-codeowners' | 'unsupported-format' | 'unreadable';
  /** One line: where ownership is declared, or why it was not assessed. */
  summary: string;
  /** The CODEOWNERS file used (or refused), relative to the repository root. */
  file?: string;
  /** Each declared owner, as the file states it, with the files it owns. Most changed files first. */
  owners?: Array<{ owner: string; changedFiles: number; affectedCallerFiles: number }>;
  ownersOmitted?: number;
  /** Changed files no rule matches. */
  uncovered?: { count: number; files: string[] };
  /** Changed files whose last matching rule names no owner. */
  declaredUnowned?: number;
  /** Changed or affected-caller files whose owner could not be resolved with certainty. */
  unassessedFiles?: number;
  /** Rules in the file that were not read (skipped). */
  unreadRules?: number;
  /** Other CODEOWNERS files present; GitHub uses only the first it finds. */
  alsoFound?: string[];
  /** `unowned-critical-path` findings, classified by the enforcement policy. */
  findings?: ClassifiedFinding[];
  /** Finding codes found but turned off by the enforcement policy. */
  codesOff?: string[];
}

export interface OwnershipInput {
  /** Files the diff changes, relative to the repository root. */
  changedFiles: readonly string[];
  /** Files that hold a caller the change affects, relative to the repository root. */
  callerFiles: readonly string[];
  /** Symbols the diff changes that carry the `hub` or `chokepoint` label. */
  changedHubs: ReadonlyArray<{ symbol: string; file: string; fanIn: number }>;
  /**
   * Changed files that hold a hub and were compared whole, not per symbol: whether the diff changed
   * the hub is not known, so no finding is raised for it.
   */
  hubFilesKeptWhole?: readonly string[];
}

export interface OwnershipResult {
  ownership: OwnershipEvidence;
  /** Raw findings; the caller classifies them by the enforcement policy. */
  findings: GovernanceFinding[];
  /** Live gaps in this answer, in prose, for the briefing's caveats. */
  disclosures: string[];
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * An owner as it is served. A validated owner is one token in a safe alphabet, so the words of an
 * instruction can only be joined by its separators: they are read as spaces for the screen.
 */
function servedOwner(owner: string): string {
  return screenServedText(owner.replace(/[-_./@+%]+/g, ' ')).withheld ? WITHHELD_SERVED_TEXT : owner;
}

export function buildOwnership(codeowners: Codeowners, input: OwnershipInput, budget: WorkBudget = { left: OWNERSHIP_WORK_BUDGET }): OwnershipResult {
  const changed = [...new Set(input.changedFiles)].sort();
  const disclosures: string[] = [];
  // GitHub assigns a pull request from the base branch's copy; this reads the working tree's.
  const touched = CODEOWNERS_LOCATIONS.filter(l => changed.includes(l));
  if (touched.length) {
    disclosures.push(`This diff changes ${touched.join(', ')}: GitHub assigns a pull request from the base branch's CODEOWNERS, and ownership here is read from the working tree.`);
  }
  if (codeowners.status === 'no-codeowners') {
    return { ownership: { status: 'no-codeowners', summary: 'not assessed (no CODEOWNERS)' }, findings: [], disclosures };
  }
  if (codeowners.status !== 'assessed') {
    const why = `${codeowners.file} ${codeowners.reason}`;
    disclosures.push(`Ownership was not assessed: ${why}.`);
    return { ownership: { status: codeowners.status, summary: `not assessed (${why})`, file: codeowners.file }, findings: [], disclosures };
  }

  const changedSet = new Set(changed);
  const callers = [...new Set(input.callerFiles)].filter(f => !changedSet.has(f)).sort();
  const resolved = new Map<string, OwnerResolution>();
  const resolve = (file: string): OwnerResolution => {
    let r = resolved.get(file);
    if (!r) {
      r = resolveOwners(codeowners, file, budget);
      // Each owner of each file is counted below, so a rule with very many owners is work too.
      if (r.kind === 'owned' && (budget.left -= r.owners.length) < 0) r = { kind: 'not-assessed', reason: 'the matching work limit was reached' };
      resolved.set(file, r);
    }
    return r;
  };
  const served = new Map<string, string>();

  // Owners are one account whatever the case of the handle; the first spelling in the file is shown.
  const byOwner = new Map<string, { owner: string; changedFiles: number; affectedCallerFiles: number }>();
  const uncovered: string[] = [];
  const reasons = new Set<string>();
  let declaredUnowned = 0;
  let unassessed = 0;
  const count = (file: string, field: 'changedFiles' | 'affectedCallerFiles'): void => {
    const r = resolve(file);
    if (r.kind === 'not-assessed') { unassessed++; reasons.add(r.reason); return; }
    if (field === 'changedFiles' && r.kind === 'uncovered') uncovered.push(file);
    if (field === 'changedFiles' && r.kind === 'declared-unowned') declaredUnowned++;
    if (r.kind !== 'owned') return;
    for (const raw of r.owners) {
      let owner = served.get(raw);
      if (owner === undefined) { owner = servedOwner(raw); served.set(raw, owner); }
      const key = owner.toLowerCase();
      const entry = byOwner.get(key) ?? { owner, changedFiles: 0, affectedCallerFiles: 0 };
      entry[field]++;
      byOwner.set(key, entry);
    }
  };
  for (const f of changed) count(f, 'changedFiles');
  for (const f of callers) count(f, 'affectedCallerFiles');

  const owners = [...byOwner.values()].sort((a, b) =>
    b.changedFiles - a.changedFiles || b.affectedCallerFiles - a.affectedCallerFiles || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));

  // A changed hub in a file no rule matches. A file that was not assessed raises nothing.
  const hubs = [...input.changedHubs]
    .filter(h => resolve(h.file).kind === 'uncovered')
    .sort((a, b) => b.fanIn - a.fanIn || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  const findings: GovernanceFinding[] = hubs.slice(0, MAX_LISTED).map(h => ({
    code: 'unowned-critical-path',
    severity: 'warning',
    source: 'blast-radius',
    subject: `${h.symbol} (${h.file})`,
    message: `${h.symbol} (${h.file}) is a hub with ${plural(h.fanIn, 'caller', 'callers')}, this diff changes it, and no rule in ${codeowners.file} covers its file`,
    location: { path: h.file },
  }));
  if (hubs.length > MAX_LISTED) {
    disclosures.push(`${hubs.length - MAX_LISTED} more changed hub(s) in files no CODEOWNERS rule covers are not listed as findings.`);
  }
  const whole = [...new Set(input.hubFilesKeptWhole ?? [])].filter(f => resolve(f).kind === 'uncovered').sort();
  if (whole.length) {
    disclosures.push(`${plural(whole.length, 'changed file', 'changed files')} no CODEOWNERS rule covers (${whole.slice(0, 3).join(', ')}${whole.length > 3 ? ', …' : ''}) ${whole.length === 1 ? 'holds' : 'hold'} a hub and ${whole.length === 1 ? 'was' : 'were'} compared whole, so whether this diff changed the hub was not assessed and no unowned-critical-path finding is raised for it.`);
  }
  if (unassessed > 0) {
    disclosures.push(`Ownership of ${plural(unassessed, 'file', 'files')} was not assessed (${[...reasons].slice(0, 2).join('; ')}${reasons.size > 2 ? '; …' : ''}); such a file is counted in ownership.unassessedFiles, never as unowned.`);
  }

  return {
    ownership: {
      status: 'assessed',
      summary: `declared in ${codeowners.file} (GitHub CODEOWNERS format, read from the working tree)`,
      file: codeowners.file,
      owners: owners.slice(0, MAX_OWNERS),
      ...(owners.length > MAX_OWNERS ? { ownersOmitted: owners.length - MAX_OWNERS } : {}),
      uncovered: { count: uncovered.length, files: uncovered.slice(0, MAX_LISTED) },
      ...(declaredUnowned ? { declaredUnowned } : {}),
      ...(unassessed ? { unassessedFiles: unassessed } : {}),
      ...(codeowners.unreadRules ? { unreadRules: codeowners.unreadRules } : {}),
      ...(codeowners.alsoFound.length ? { alsoFound: codeowners.alsoFound } : {}),
    },
    findings,
    disclosures,
  };
}

/**
 * The receipt line that names who to raise a change to, or nothing when no owner resolved:
 * "raise to: `@org/api-team` (2 changed files), `@org/infra` (callers affected)".
 */
export function raiseToLine(ownership: OwnershipEvidence | undefined, max = 5): string | undefined {
  const owners = ownership?.status === 'assessed' ? ownership.owners ?? [] : [];
  if (!owners.length) return undefined;
  const total = owners.length + (ownership?.ownersOmitted ?? 0);
  const parts = owners.slice(0, max).map(o => {
    const why = [
      ...(o.changedFiles ? [plural(o.changedFiles, 'changed file', 'changed files')] : []),
      ...(o.affectedCallerFiles ? ['callers affected'] : []),
    ].join(', ');
    return `\`${o.owner}\` (${why})`;
  });
  return `raise to: ${parts.join(', ')}${total > max ? `, and ${total - max} more` : ''}`;
}
