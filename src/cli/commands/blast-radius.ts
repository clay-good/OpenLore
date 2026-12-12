/**
 * `openlore blast-radius` — the pre-flight blast-radius guard's CLI + git-hook
 * surface (change: add-preflight-blast-radius-guard).
 *
 * Prints the conclusion-shaped structural briefing for the current diff (the
 * same briefing the `blast_radius` MCP tool returns), and can install an
 * ADVISORY pre-commit hook that emits it before every commit. Per the spec
 * (cli/PreflightHookIsOptInAndAdvisory, mcp-handlers/AdvisoryByDefault): the
 * hook is opt-in, advisory by default (exit 0), and only blocks a commit when
 * `.openlore/config.json` `blastRadius.block` names a high-risk pattern that the
 * diff actually triggers. Transient failures (no graph, not a repo) never block.
 */

import { Command } from 'commander';
import { isChangedSetCaveat } from '../../core/services/symbol-changed-set.js';
import { writeStdout, writeStderr } from '../output.js';
import { logger, configureLogger } from '../../utils/logger.js';
import { renderPushedMemories } from './pushed-memory-render.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { readOpenLoreConfig } from '../../core/services/config-manager.js';
import type { BlastRadiusBriefing } from '../../core/services/mcp-handlers/blast-radius.js';
import { dispatchTool } from '../../core/services/tool-dispatch.js';
import type { BlastRadiusBlockPattern } from '../../types/index.js';
import {
  displayHookPath,
  hookUninstallRefusal,
  hookManagerWarning,
  isResolvedGitRepository,
  resolveGitHookTarget,
  resolveTrustedHookLauncher,
  renderTrustedHookCommand,
  updateHookFile,
  insertHookBlock,
} from '../git-hooks.js';
import { toCliVocabulary } from '../surface-vocabulary.js';

const HOOK_MARKER = '# openlore-blast-radius-hook';

const renderHookContent = (command: string) => `${HOOK_MARKER}
# Advisory pre-flight blast-radius briefing before each commit.
# Advisory by default (exit 0); blocks only on a configured high-risk pattern.
${command} 2>&1
BLAST_EXIT=$?
if [ "$BLAST_EXIT" -ne 0 ]; then
  exit "$BLAST_EXIT"
fi
# end-openlore-blast-radius-hook
`;

export async function installBlastRadiusHook(rootPath: string): Promise<void> {
  const target = await resolveGitHookTarget(rootPath, 'pre-commit');
  const hookPath = target.hookPath;

  if (!(await isResolvedGitRepository(rootPath, target))) {
    logger.error('Not a git repository. Cannot install hook.');
    process.exitCode = 1;
    return;
  }
  if (!target.canInstall) {
    logger.warning(hookManagerWarning(target, 'openlore blast-radius --hook'));
    return;
  }
  const launcher = await resolveTrustedHookLauncher(rootPath);
  if (!launcher) { logger.error('Cannot pin an OpenLore installation outside this repository. Install OpenLore globally and retry.'); process.exitCode = 1; return; }
  const hookContent = renderHookContent(renderTrustedHookCommand(launcher, ['blast-radius', '--hook']));
  let alreadyInstalled = false;
  const result = await updateHookFile(hookPath, (existing) => {
    if (existing?.includes(HOOK_MARKER)) { alreadyInstalled = true; const refreshed = existing.replace(/# openlore-blast-radius-hook[\s\S]*?# end-openlore-blast-radius-hook/, hookContent.trimEnd()); return refreshed === existing ? null : refreshed; }
    return insertHookBlock(existing, hookContent);
  });
  if (result.status === 'unavailable') {
    logger.warning(`Cannot install the blast-radius hook at ${displayHookPath(hookPath)}: ${result.reason}`);
    return;
  }
  if (alreadyInstalled) {
    logger.success('Advisory blast-radius pre-commit hook already installed.');
    return;
  }
  logger.success(`Advisory blast-radius pre-commit hook installed at ${displayHookPath(hookPath)}`);
  logger.discovery('It is advisory (never blocks). Set blastRadius.block in .openlore/config.json to block on a named high-risk pattern.');
}

export async function uninstallBlastRadiusHook(rootPath: string): Promise<void> {
  const target = await resolveGitHookTarget(rootPath, 'pre-commit');
  const refusal = hookUninstallRefusal(target);
  if (refusal) {
    logger.warning(refusal);
    return;
  }
  const { hookPath } = target;
  let found = false;
  let blockFound = false;
  const result = await updateHookFile(hookPath, (existing) => {
    if (existing === null) return null;
    found = true;
    const cleaned = existing.replace(
      new RegExp(`\\n*${HOOK_MARKER}[\\s\\S]*?# end-openlore-blast-radius-hook\\n*`, 'g'),
      '\n',
    );
    if (cleaned === existing) return null;
    blockFound = true;
    return cleaned.trimEnd() + '\n';
  });
  if (result.status === 'unavailable') {
    logger.warning(`Cannot uninstall the blast-radius hook at ${displayHookPath(hookPath)}: ${result.reason}`);
  } else if (!found) {
    logger.discovery('No pre-commit hook found; nothing to uninstall.');
  } else if (!blockFound) {
    logger.discovery('Blast-radius hook block not present; nothing to uninstall.');
  } else {
    logger.success('Removed the advisory blast-radius pre-commit hook block.');
  }
}

/** Which configured block patterns the briefing actually triggers.
 * Reads the uncapped `*.orphaned` counts, never the display-capped `items` arrays —
 * a triggering issue could otherwise be sliced off and the block silently fail to fire.
 * `block` is defensively coerced to an array by the caller before this runs. */
export function triggeredBlockPatterns(
  briefing: BlastRadiusBriefing,
  block: readonly BlastRadiusBlockPattern[],
): BlastRadiusBlockPattern[] {
  const fired: BlastRadiusBlockPattern[] = [];
  for (const pattern of block) {
    if (pattern === 'orphans-anchored-memory' && briefing.memory.orphaned > 0) fired.push(pattern);
    if (pattern === 'orphans-anchored-decision' && briefing.decisions.orphaned > 0) fired.push(pattern);
  }
  return fired;
}

/** Compact human rendering of the briefing (to stderr for hook mode). */
function renderHuman(b: BlastRadiusBriefing): string {
  const lines: string[] = [];
  lines.push('');
  lines.push('🛫 Pre-flight blast radius (advisory)');
  lines.push('   ' + b.headline);
  // Surface a silent base-ref fallback here too (not only in the JSON caveats), so a
  // typo'd --base never makes the human briefing misrepresent what it diffed.
  if (b.baseRefFallback) {
    lines.push(`   ⚠ base ref "${b.baseRefFallback.requested}" did not resolve — diffed against "${b.baseRefFallback.resolved}" instead.`);
  }
  // Index staleness: a risk headline over a graph that predates the working tree must say so.
  if (b.confidenceBoundary?.staleness?.detail) {
    lines.push(`   ⚠ ${b.confidenceBoundary.staleness.detail}`);
  }
  // A dispatch the call graph cannot follow is exactly what makes a blast radius a lower bound, so
  // the terminal reader gets the same disclosure the JSON carries — rendered FROM the structured
  // crossing, never assembled separately (change: disclose-dynamic-boundary-regions).
  const dynamicCrossing = b.confidenceBoundary?.knownUnknowable
    ?.find(c => c.kind === 'dynamic-boundary')?.detail;
  if (dynamicCrossing) lines.push(`   ⚠ ${dynamicCrossing}`);
  // How precisely the changed symbols were identified, straight from the briefing's own caveats:
  // the headline can only strengthen the reading ("no symbol differs"), so the weakening side
  // belongs in the terminal too (change: add-symbol-content-hashes).
  for (const caveat of b.caveats ?? []) {
    if (isChangedSetCaveat(caveat)) lines.push(`   ⚠ ${caveat}`);
  }
  if (b.impact.hubsTouched.length > 0) {
    lines.push('   Hubs: ' + b.impact.hubsTouched.map(h => `${h.symbol} (${h.fanIn} callers)`).join(', '));
  }
  if (b.impact.layersCrossed.length > 0) lines.push('   Layers crossed: ' + b.impact.layersCrossed.join(', '));
  if (b.impact.governingDecisions.length > 0) {
    lines.push('   Governing decisions: ' + b.impact.governingDecisionProvenance.map(d => `[${d.provenance}] ${d.title}`).join('; '));
  }
  if (b.tests.count > 0) {
    const files = b.tests.files ?? [];
    lines.push(`   Tests to run: ${b.tests.count} test(s) in ${files.length} file(s)`);
    for (const file of files) lines.push(`     ${file}`);
  }
  if (b.tests.truncatedAtDepth !== undefined) {
    lines.push(`   ⚠ Test reachability was truncated at depth ${b.tests.truncatedAtDepth}; deeper tests may exist.`);
  }
  const testSoundness = b.tests.soundness as { caveats?: string[] } | undefined;
  for (const caveat of testSoundness?.caveats ?? []) {
    if (/substring fallback|may have widened/i.test(caveat)) lines.push(`   ⚠ ${caveat}`);
  }
  for (const m of b.memory.willDrift) lines.push(`   ⚠ memory [${m.provenance}] ${m.kind === 'memory-orphaned' ? 'ORPHANED' : 'drifted'}: ${m.message}`);
  const memTotal = b.memory.drifted + b.memory.orphaned;
  if (memTotal > b.memory.willDrift.length) lines.push(`   … and ${memTotal - b.memory.willDrift.length} more anchored memor${memTotal - b.memory.willDrift.length === 1 ? 'y' : 'ies'}`);
  // Notes pushed by a matching trigger: one line each, terminal-safe and cut short — the JSON carries
  // the full content (change: add-memory-trigger-predicates).
  lines.push(...renderPushedMemories(b, '   '));
  // Generated files the diff changed, with their source and regenerate command (add-generated-file-guard).
  const GENERATED_SHOWN = 5;
  for (const g of (b.generated ?? []).slice(0, GENERATED_SHOWN)) {
    const from = g.generatedFrom === 'unknown' ? 'source unknown'
      : `from ${g.generatedFrom.map(s => (g.sourceNotFound?.includes(s) ? `${s} (not at that path)` : s)).join(', ')}`;
    const regen = g.regenerateWith === 'unknown' ? '' : `; regenerate: ${g.regenerateWith}`;
    lines.push(sanitizeForTerminal(`   ⚠ ${g.kind} ${g.file} (${g.rule}: ${g.matched}) — ${from}${regen}`));
  }
  if ((b.generated?.length ?? 0) > GENERATED_SHOWN) lines.push(`   … and ${b.generated!.length - GENERATED_SHOWN} more generated file(s)`);
  // References the diff adds that resolve to nothing (add-phantom-reference-findings).
  const REFERENCES_SHOWN = 5;
  for (const u of (b.phantomReferences?.unresolved ?? []).slice(0, REFERENCES_SHOWN)) {
    lines.push(sanitizeForTerminal(`   ⚠ ${u.code}: ${u.subject} (${u.path}${u.line ? `:${u.line}` : ''})`));
  }
  const refTotal = b.phantomReferences?.count ?? 0;
  if (refTotal > REFERENCES_SHOWN) lines.push(`   … and ${refTotal - REFERENCES_SHOWN} more unresolved reference(s)`);
  // Env vars the diff stops reading that infrastructure still sets (add-iac-code-binding).
  const ENV_SITES_SHOWN = 5;
  for (const e of b.envDeclarations?.stillSet ?? []) {
    const shown = e.sites.slice(0, ENV_SITES_SHOWN).map(x => `${x.file}:${x.line}`).join(', ');
    const more = e.sites.length > ENV_SITES_SHOWN ? ` and ${e.sites.length - ENV_SITES_SHOWN} more` : '';
    lines.push(sanitizeForTerminal(`   ⚠ env ${e.name} is no longer read, but is still set in ${shown}${more}`));
  }
  // OpenAPI operations served by routes in the changed files (add-contract-graph-projection).
  for (const c of b.contracts?.contracts ?? []) {
    const req = [...c.requiredParams, ...c.requiredBody];
    lines.push(sanitizeForTerminal(`   · contract ${c.operation} (${c.spec}), served by ${c.route.method} ${c.route.path} in ${c.route.file}${c.deprecated ? '; deprecated' : ''}${req.length ? `; requires ${req.join(', ')}` : ''}`));
  }
  if (b.contracts?.omitted) lines.push(`   … and ${b.contracts.omitted} more contract operation(s)`);
  // Issues one per line; domain-level gaps (an ADR names a touched domain) as one summary line.
  const issues = b.decisions.items.filter(i => i.kind !== 'adr-gap');
  for (const d of issues) lines.push(`   ⚠ decision [${d.provenance}] ${d.kind}: ${d.message}`);
  if (b.decisions.orphaned > issues.length) lines.push(`   … and ${b.decisions.orphaned - issues.length} more decision issue(s)`);
  const gapCount = b.decisions.affected - b.decisions.orphaned;
  if (gapCount > 0) {
    const ids = b.decisions.items.filter(i => i.kind === 'adr-gap').map(i => /referenced by (\S+?):/.exec(i.message)?.[1]).filter((id): id is string => !!id);
    const shown = ids.slice(0, 8).join(', ');
    lines.push(`   · ${gapCount} ADR(s) name a domain this change touches${shown ? `: ${shown}${gapCount > 8 ? ', …' : ''}` : ''} (review only if the change alters what they decide)`);
  }
  const SPEC_SHOWN = 5;
  for (const s of b.specs.items.slice(0, SPEC_SHOWN)) lines.push(`   ⚠ spec ${s.kind}: ${s.message}`);
  if (b.specs.willGoStale > SPEC_SHOWN) lines.push(`   … and ${b.specs.willGoStale - SPEC_SHOWN} more spec issue(s)`);
  lines.push('');
  return lines.join('\n');
}

export interface BlastRadiusCliOptions {
  cwd?: string;
  base?: string;
  json?: boolean;
  hook?: boolean;
  installHook?: boolean;
  uninstallHook?: boolean;
}

export async function runBlastRadiusCli(opts: BlastRadiusCliOptions): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();

  if (opts.installHook) { await installBlastRadiusHook(cwd); return typeof process.exitCode === 'number' ? process.exitCode : 0; }
  if (opts.uninstallHook) { await uninstallBlastRadiusHook(cwd); return 0; }

  // Suppress the per-call "Successfully validated directory" chatter from the
  // composed handlers so the briefing (and --json) is the only thing on stdout.
  configureLogger({ quiet: true });
  let result: BlastRadiusBriefing | { error: string };
  try {
    result = await dispatchTool('blast_radius', { directory: cwd, baseRef: opts.base }, cwd) as BlastRadiusBriefing | { error: string };
  } catch (err) {
    // Final advisory safety net: a throw from a composed handler (e.g.
    // validateDirectory on a bad path, corrupt config/JSON) must NEVER block a
    // commit. Treat it exactly like an `{error}` return — surface and exit 0.
    result = { error: err instanceof Error ? err.message : String(err) };
  } finally {
    configureLogger({ quiet: false });
  }

  if ('error' in result) {
    // Advisory: an infrastructure failure (no graph, not a repo) must NEVER block
    // a commit. Surface the reason and exit 0 in hook mode.
    const error = toCliVocabulary(String(result.error));
    if (opts.json) await writeStdout(JSON.stringify({ status: 'unavailable', error }, null, 2) + '\n');
    else logger.warning(`blast-radius: ${error}`);
    return 0;
  }

  if (opts.json) {
    await writeStdout(JSON.stringify(result, null, 2) + '\n');
  } else {
    // Hook mode prints to stderr so it never pollutes scripted stdout.
    const out = renderHuman(result);
    // Through writeStderr, not process.stderr: the hook branch renders the SAME
    // repository-derived report (hub symbols, spec messages, test paths) that the
    // stdout branch sanitizes, so writing it raw here would reopen the hole for
    // exactly the commit-gate run whose verdict matters most.
    if (opts.hook) await writeStderr(out + '\n');
    else await writeStdout(out + '\n');
  }

  if (opts.hook) {
    // Config read is also advisory-safe: a throw here (or a malformed `block`) must
    // never block a commit. `readOpenLoreConfig` already tolerates unparseable JSON
    // (returns null); we additionally coerce `block` to an array so a valid-JSON but
    // wrong-typed value (e.g. `"block": {}` or a bare string) cannot throw on iteration.
    let block: BlastRadiusBlockPattern[];
    try {
      const config = await readOpenLoreConfig(cwd);
      const raw = config?.blastRadius?.block;
      block = Array.isArray(raw) ? raw : [];
    } catch { block = []; }
    const fired = triggeredBlockPatterns(result, block);
    if (fired.length > 0) {
      // `fired` echoes pattern names read from .openlore/config.json, which is
      // repository content like any other — sanitized sink, not a raw one.
      await writeStderr(
        `\n⛔ blast-radius: commit blocked by configured high-risk pattern(s): ${fired.join(', ')}.\n` +
        `   Resolve the flagged risk, or commit with --no-verify to override.\n\n`,
      );
      return 1;
    }
  }
  return 0;
}

export const blastRadiusCommand = new Command('blast-radius')
  .description('Pre-flight structural blast-radius briefing for the current diff (advisory). Composes impact, test selection, and spec/memory drift.')
  .option('--base <ref>', 'Git ref to diff the working tree against (default HEAD)')
  .option('--json', 'Emit the briefing as JSON', false)
  .option('--hook', 'Hook mode: print to stderr and block only on a configured high-risk pattern', false)
  .option('--install-hook', 'Install the advisory pre-commit hook', false)
  .option('--uninstall-hook', 'Remove the advisory pre-commit hook', false)
  .action(async (opts: { base?: string; json?: boolean; hook?: boolean; installHook?: boolean; uninstallHook?: boolean }) => {
    const code = await runBlastRadiusCli({
      base: opts.base,
      json: opts.json,
      hook: opts.hook,
      installHook: opts.installHook,
      uninstallHook: opts.uninstallHook,
    });
    process.exit(code);
  });
