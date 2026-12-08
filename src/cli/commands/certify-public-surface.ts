/**
 * `openlore certify-public-surface` — the public API surface contract's CLI surface
 * (change: add-public-api-surface-contract).
 *
 * With no `--base` it prints the public surface (exported symbols + signatures); with
 * `--base <ref>` it prints the deterministic breaking-change verdict for the working
 * tree, each breaking change paired with the in-repo consumers it breaks. Deterministic, offline.
 * Advisory: it is a report, never a gate (it does not block). Its one write is `--accept`, which
 * records the current breaking findings, with a required justification, in the checked-in
 * `.openlore/public-surface-baseline.jsonl` (change: add-public-surface-acceptance-baseline).
 */

import { Command } from 'commander';
import { logger, configureLogger } from '../../utils/logger.js';
import { writeStdout } from '../output.js';
import { dispatchTool } from '../../core/services/tool-dispatch.js';
import {
  isAcceptableFinding,
  justificationError,
  writeAcceptedBreakages,
} from '../../core/services/mcp-handlers/public-surface-baseline.js';
import { verifyDecisionCurrent } from '../../core/services/mcp-handlers/claim-verification.js';
import type { GovernanceFinding } from '../../core/services/mcp-handlers/enforcement-policy.js';
import { positiveIntegerOption } from '../numeric-options.js';
import { toCliVocabulary } from '../surface-vocabulary.js';

interface SurfaceChangeOut {
  changeKind: string;
  class: 'breaking' | 'non-breaking' | 'potentially-breaking';
  name: string;
  file: string;
  before?: string;
  after?: string;
  reasons: string[];
  ruleCodes?: string[];
  rename?: { to: string; file: string };
  consumers?: Array<{ name: string; file: string }>;
  consumersTruncated?: number;
  crossRepoConsumers?: Array<{ repo: string; name: string; file: string }>;
  crossRepoConsumersTruncated?: number;
  consumerCount?: number;
  breakingClass?: 'breaking-consumed' | 'breaking-unconsumed-in-index';
}

interface AcceptedOut {
  code: string;
  subject: string;
  justification: string;
  decision?: string;
}

interface SurfaceResult {
  mode: 'surface';
  surface: Array<{ name: string; file: string; kind: string; signature?: string }>;
  total: number;
  truncated: { omitted: number } | null;
  confidenceBoundary?: {
    complete?: boolean;
    incompleteBecause?: Array<{ channel: string; detail: string }>;
  };
}

interface DiffResult {
  mode: 'diff';
  base: string;
  head: string;
  baseRefFallback?: { requested: string; resolved: string };
  overall: 'breaking' | 'non-breaking' | 'potentially-breaking';
  summary: { breaking: number; potentiallyBreaking: number; nonBreaking: number; notAssessed?: number; notAssessedBreakdown?: { codeFiles: number; signatures: number; memberDeclarations: number }; breakingConsumed?: number; breakingUnconsumedInIndex?: number; accepted?: number };
  changes: SurfaceChangeOut[];
  breaking: SurfaceChangeOut[];
  suggestedBump?: 'major' | 'minor' | 'patch' | null;
  suggestedBumpWithheld?: string;
  findings?: GovernanceFinding[];
  consumerCensus?: { scope: 'in-repo' | 'federation'; reposConsulted?: string[]; reposSkipped?: Array<{ name: string }>; unknownRepos?: string[]; sharedNames?: string[] };
  baseline?: {
    path: string;
    error?: string;
    entries?: number;
    accepted: AcceptedOut[];
    stale: Array<AcceptedOut & { reason: string; supersededBy?: string }>;
    unmatched: Array<{ code: string; subject: string }>;
  };
  soundness?: { posture: string; languages: string; types?: string };
  confidenceBoundary?: {
    knownUnknowable?: Array<{ detail: string }>;
    integrity?: { verdict?: string; detail?: string };
    staleness?: { detail?: string };
    /** Every cause the boundary names, the handler's live disclosures included. */
    incompleteBecause?: Array<{ channel: string; detail: string }>;
  };
}

/** Repository-controlled text on one line: a newline must never forge a line of this report. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const ICON: Record<string, string> = { breaking: '🛑', 'potentially-breaking': '⚠️', 'non-breaking': '✅' };

/** Exported for the renderer tests: the listing must show its own boundary, not only `--json`. */
export function renderSurface(r: SurfaceResult): string {
  const lines: string[] = ['', `📦 Public API surface — ${r.total} exported symbol(s)`];
  for (const s of r.surface) {
    lines.push(`   • ${s.name}  [${s.kind}]  ${s.file}${s.signature ? `\n        ${s.signature}` : ''}`);
  }
  if (r.truncated) lines.push(`   … and ${r.truncated.omitted} more (raise --max to see them)`);
  // The listing's own boundary. Printed only in `--json`, a listing that does not enumerate Go,
  // C++ or Lua exports read on the terminal as the whole surface — which is the very thing the
  // disclosure exists to prevent.
  for (const why of r.confidenceBoundary?.incompleteBecause ?? []) {
    lines.push(`   ⚠ ${oneLine(why.detail)}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Exported for the renderer tests: the verdict line and the counts line must agree, which only a
 * rendering assertion can hold (a ⚠️ verdict printed over three zeros shipped once).
 */
export function renderDiff(r: DiffResult): string {
  const lines: string[] = ['', `📐 Public API surface contract — verdict: ${ICON[r.overall]} ${r.overall.toUpperCase()}`];
  lines.push(`   base: ${r.base} → ${r.head}`);
  if (r.baseRefFallback) lines.push(`   ⚠ requested base "${r.baseRefFallback.requested}" did not resolve — certified against "${r.baseRefFallback.resolved}" (--allow-base-fallback)`);
  // The not-assessed count belongs on this line. Without it a ⚠️ POTENTIALLY-BREAKING verdict
  // printed over `0 breaking · 0 potentially-breaking · 0 non-breaking` — the headline and the
  // tally disagreeing on one screen, with nothing to say which to believe.
  const notAssessed = r.summary.notAssessed ?? 0;
  // Named by UNIT: the three causes are a file, a symbol and a declaration, while the counts
  // beside them are changes. `3 not assessed` alone told a reader nothing about what the 3 were.
  const b = r.summary.notAssessedBreakdown;
  const units = b
    ? [
      ...(b.codeFiles ? [`${b.codeFiles} file(s)`] : []),
      ...(b.signatures ? [`${b.signatures} symbol(s)`] : []),
      ...(b.memberDeclarations ? [`${b.memberDeclarations} member method declaration(s)`] : []),
    ].join(', ')
    : '';
  const counted = r.summary.breaking + r.summary.potentiallyBreaking + r.summary.nonBreaking;
  // Three zeros under a verdict say nothing a reader can act on, whichever icon stands above them.
  lines.push(counted === 0 && notAssessed === 0
    ? '   no change to the public surface'
    : `   ${r.summary.breaking} breaking · ${r.summary.potentiallyBreaking} potentially-breaking · ${r.summary.nonBreaking} non-breaking`
      + (notAssessed > 0 ? ` · ${notAssessed} not assessed${units ? ` (${units})` : ''}` : ''));
  if (r.summary.breaking > 0 && r.summary.breakingConsumed !== undefined) {
    const scope = r.consumerCensus?.reposConsulted?.length ? 'in this repo or a federated repo' : 'in this repo';
    lines.push(`   breaking: ${r.summary.breakingConsumed} consumed, ${r.summary.breakingUnconsumedInIndex ?? 0} with no indexed consumer ${scope} (not "safe")`);
  }
  if (r.consumerCensus?.scope === 'federation') {
    lines.push(`   federation: checked ${r.consumerCensus.reposConsulted?.length ? r.consumerCensus.reposConsulted.join(', ') : 'no sibling repo (is a federation registry set up?)'}${r.consumerCensus.reposSkipped?.length ? `; skipped ${r.consumerCensus.reposSkipped.map((x) => x.name).join(', ')}` : ''}${r.consumerCensus.unknownRepos?.length ? `; unknown ${r.consumerCensus.unknownRepos.join(', ')}` : ''}`);
  }
  if (r.baseline?.error) lines.push(`   ⚠ ${r.baseline.path}: ${oneLine(r.baseline.error)}`);
  else if (r.baseline) lines.push(`   accepted baseline ${r.baseline.path}: ${r.baseline.accepted.length} accepted · ${r.baseline.stale.length} stale · ${r.baseline.unmatched.length} unmatched`);
  if (r.suggestedBump) lines.push(`   suggested version bump: ${r.suggestedBump}`);
  else if (r.suggestedBump === null) lines.push(`   suggested version bump: withheld (${r.suggestedBumpWithheld ?? 'compatibility not proven'})`);
  if (r.confidenceBoundary?.integrity?.detail) lines.push(`   ⚠ index integrity ${r.confidenceBoundary.integrity.verdict}: ${r.confidenceBoundary.integrity.detail}`);
  if (r.confidenceBoundary?.staleness?.detail) lines.push(`   ⚠ ${r.confidenceBoundary.staleness.detail}`);
  // Every other cause the boundary names, which this renderer used to drop: a signature stored
  // only up to a cut arrived on the handler's `disclosures` channel and was printed nowhere, so
  // the only ⚠ a reader saw was about index staleness.
  for (const why of r.confidenceBoundary?.incompleteBecause ?? []) {
    if (why.channel === 'integrity' || why.channel === 'staleness') continue;
    lines.push(`   ⚠ ${oneLine(why.detail)}`);
  }
  const ranked = [...r.changes].sort((a, b) => order(a.class) - order(b.class));
  for (const c of ranked) {
    lines.push(`   ${ICON[c.class]} ${c.class}  ${c.name}  (${c.changeKind})  ${c.file}${c.ruleCodes?.length ? `  [${c.ruleCodes.join(', ')}]` : ''}`);
    for (const reason of c.reasons) lines.push(`        - ${reason}`);
    const breaking = r.breaking.find((b) => b.name === c.name && b.file === c.file && b.changeKind === c.changeKind);
    if (breaking?.breakingClass) lines.push(`        ${breaking.breakingClass}`);
    if (breaking?.consumers?.length) {
      lines.push(`        breaks ${breaking.consumers.length}${breaking.consumersTruncated ? `+${breaking.consumersTruncated}` : ''} in-repo consumer(s): ${breaking.consumers.slice(0, 5).map((x) => x.name).join(', ')}${breaking.consumers.length > 5 ? ' …' : ''}`);
    }
    if (breaking?.crossRepoConsumers?.length) {
      lines.push(`        breaks ${breaking.crossRepoConsumers.length}${breaking.crossRepoConsumersTruncated ? `+${breaking.crossRepoConsumersTruncated}` : ''} consumer(s) in federated repos (matched by name): ${breaking.crossRepoConsumers.slice(0, 5).map((x) => `${x.repo}:${x.name}`).join(', ')}${breaking.crossRepoConsumers.length > 5 ? ' …' : ''}`);
    }
    const subject = `${c.file}::${c.name}`;
    for (const a of r.baseline?.accepted ?? []) {
      if (a.subject === subject) lines.push(`        accepted ${a.code}${a.decision ? ` (decision ${a.decision})` : ''}: ${oneLine(a.justification)}`);
    }
    for (const a of r.baseline?.stale ?? []) {
      if (a.subject === subject) lines.push(`        ⚠ stale acceptance of ${a.code}, still reported: ${oneLine(a.reason)}`);
    }
  }
  for (const ku of r.confidenceBoundary?.knownUnknowable ?? []) lines.push(`   ⚠ ${ku.detail}`);
  // A signature verdict rests on the TEXT of a type annotation; say so where the verdict is read.
  // A green `patch` over a type that resolves differently is the one false "proven" this pass can
  // still reach, and it reached the terminal unlabelled.
  if (r.soundness?.types && r.changes.some((c) => c.changeKind === 'signature')) lines.push(`   ⚠ ${oneLine(r.soundness.types)}`);
  lines.push('');
  return lines.join('\n');
}

function order(cls: string): number {
  return cls === 'breaking' ? 0 : cls === 'potentially-breaking' ? 1 : 2;
}

export interface CertifyPublicSurfaceCliOptions {
  cwd?: string;
  base?: string;
  max?: number;
  json?: boolean;
  allowBaseFallback?: boolean;
  federation?: boolean;
  federationRepos?: string[];
  /** Record the current breaking findings as accepted (requires `base` and `justification`). */
  accept?: boolean;
  justification?: string;
  /** Anchor the acceptance to this decision id; it must be current. */
  decision?: string;
}

async function refuse(opts: CertifyPublicSurfaceCliOptions, error: string): Promise<number> {
  if (opts.json) await writeStdout(JSON.stringify({ status: 'refused', error }, null, 2) + '\n');
  else logger.warning(`certify-public-surface: ${oneLine(error)}`);
  return 1;
}

export async function runCertifyPublicSurfaceCli(opts: CertifyPublicSurfaceCliOptions): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  const decision = opts.decision?.trim().toLowerCase();
  if (!opts.accept && (opts.justification !== undefined || opts.decision !== undefined)) {
    return refuse(opts, '--justification and --decision only apply with --accept');
  }
  if (!opts.base && (opts.federation || opts.federationRepos?.length)) {
    return refuse(opts, '--federation only applies with --base: it counts the consumers of a diff\'s breaking changes');
  }
  if (opts.accept) {
    // Refuse before any analysis runs: an acceptance without a reason is never written.
    if (!opts.base) return refuse(opts, '--accept needs --base <ref>: it accepts the breaking findings of that diff');
    const invalid = justificationError(opts.justification);
    if (invalid !== null) return refuse(opts, `refusing to accept: ${invalid}`);
    if (decision !== undefined) {
      const check = await verifyDecisionCurrent(cwd, decision) as { verdict?: string; reason?: string };
      if (check.verdict !== 'confirmed') return refuse(opts, `refusing to anchor to decision ${decision}: ${check.reason ?? 'it is not current'}`);
    }
  }
  configureLogger({ quiet: true });
  let result: unknown;
  try {
    result = await dispatchTool('certify_public_surface', {
      directory: cwd,
      baseRef: opts.base,
      maxResults: opts.max,
      allowBaseFallback: opts.allowBaseFallback,
      ...(opts.federation ? { federation: true } : {}),
      ...(opts.federationRepos?.length ? { federationRepos: opts.federationRepos } : {}),
    }, cwd);
  } catch (err) {
    result = { error: err instanceof Error ? err.message : String(err) };
  } finally {
    configureLogger({ quiet: false });
  }

  if (result && typeof result === 'object' && 'error' in result) {
    const error = toCliVocabulary((result as { error: string }).error);
    if (opts.json) await writeStdout(JSON.stringify({ status: 'unavailable', error }, null, 2) + '\n');
    else logger.warning(`certify-public-surface: ${error}`);
    return 1;
  }

  if (opts.accept) return acceptFindings(cwd, opts, result as DiffResult, decision);

  if (opts.json) {
    await writeStdout(JSON.stringify(result, null, 2) + '\n');
  } else {
    const r = result as SurfaceResult | DiffResult;
    await writeStdout((r.mode === 'diff' ? renderDiff(r as DiffResult) : renderSurface(r as SurfaceResult)) + '\n');
  }
  return 0;
}

/** Write the diff's unaccepted breaking findings to the baseline. */
async function acceptFindings(cwd: string, opts: CertifyPublicSurfaceCliOptions, r: DiffResult, decision: string | undefined): Promise<number> {
  // A baseline that could not be read is never overwritten: that would erase its entries.
  if (r.baseline?.error) return refuse(opts, `refusing to accept: ${r.baseline.error}`);
  // Accept only what was computed against the base the operator named.
  if (r.baseRefFallback) {
    return refuse(opts, `refusing to accept: base "${r.baseRefFallback.requested}" did not resolve, and the findings were computed against "${r.baseRefFallback.resolved}"`);
  }
  const acceptable = (r.findings ?? []).filter(isAcceptableFinding);
  if (acceptable.length === 0) {
    const message = 'no unaccepted breaking finding in this diff; nothing to accept';
    if (opts.json) await writeStdout(JSON.stringify({ status: 'nothing-to-accept', message }, null, 2) + '\n');
    else await writeStdout(`\n${message}\n\n`);
    return 0;
  }
  let written;
  try {
    written = await writeAcceptedBreakages(cwd, acceptable, opts.justification ?? '', decision);
  } catch (error) {
    return refuse(opts, `could not write the baseline: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (opts.json) {
    await writeStdout(JSON.stringify({ status: 'accepted', ...written }, null, 2) + '\n');
  } else {
    const lines = ['', `✍️  Accepted ${written.added.length} breaking finding(s)${written.replaced.length ? `, re-accepted ${written.replaced.length}` : ''} in ${written.path}`];
    for (const entry of written.added) lines.push(`   • ${entry.code}  ${entry.subject}`);
    for (const { before, after } of written.replaced) {
      lines.push(`   • re-accepted ${after.code}  ${after.subject}${before.decision !== after.decision ? `  (decision ${before.decision ?? 'none'} → ${after.decision ?? 'none'})` : ''}`);
    }
    if (written.git.state === 'ignored') {
      lines.push(`   Git ignores this file (a .gitignore rule). Add it once so the acceptance is reviewed with the change:`, `     ${written.git.addCommand}`);
    } else if (written.git.state === 'unknown') {
      lines.push(`   ⚠ Could not ask Git whether it will pick this file up (${oneLine(written.git.reason)}). Check \`git status\`.`);
    } else if (written.git.state !== 'not-a-git-work-tree') {
      lines.push('   Commit this file so the acceptance is reviewed with the change.');
    }
    lines.push('');
    await writeStdout(lines.join('\n') + '\n');
  }
  return 0;
}

export const certifyPublicSurfaceCommand = new Command('certify-public-surface')
  .description('Certify the public API surface (no --base) or the breaking-change verdict for the working-tree diff (--base <ref>): removed/renamed exports, incompatible signatures, each breaking change with its consumers. --accept records intended breakages with a justification. Deterministic, never blocks.')
  .option('--base <ref>', 'Diff the working tree\'s public surface against this git ref (e.g. HEAD, main) for a breaking-change verdict')
  .option('--max <n>', 'Limit the surface listing in surface mode (default 200, capped 500)', positiveIntegerOption('--max'))
  .option('--allow-base-fallback', 'Accept the disclosed main → master → HEAD~1 fallback when --base does not resolve, instead of erroring', false)
  .option('--federation', 'Also count consumers in indexed sibling repos (.openlore/federation.json)', false)
  .option('--federation-repos <names>', 'Limit --federation to these comma-separated registry repo names', (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean))
  .option('--accept', 'Record this diff\'s breaking findings as intentionally accepted in .openlore/public-surface-baseline.jsonl (requires --base and --justification)', false)
  .option('--justification <text>', 'Why the accepted breakage is intended (required with --accept)')
  .option('--decision <id>', 'Anchor the acceptance to a current decision id; it expires when that decision is superseded')
  .option('--json', 'Emit the result as JSON', false)
  .action(async (opts: {
    base?: string; max?: number; json?: boolean; allowBaseFallback?: boolean; federation?: boolean;
    federationRepos?: string[]; accept?: boolean; justification?: string; decision?: string;
  }) => {
    const code = await runCertifyPublicSurfaceCli({
      base: opts.base,
      max: opts.max,
      json: opts.json,
      allowBaseFallback: opts.allowBaseFallback,
      federation: opts.federation,
      federationRepos: opts.federationRepos,
      accept: opts.accept,
      justification: opts.justification,
      decision: opts.decision,
    });
    process.exit(code);
  });
