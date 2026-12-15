/**
 * Spec 25 — honesty-contract enforcement (the guard the contract asks for).
 *
 * docs/AGENT-BENCHMARKS.md, the orient skill, and the install template make
 * public cost/token claims. This test makes the honesty contract executable
 * rather than aspirational:
 *   1. The README cites no benchmark figure; the measured values below live in
 *      docs/AGENT-BENCHMARKS.md with their method, losses included.
 *   2. The retired unproven estimates must never reappear in any shipped surface.
 *
 * If you change a published number without updating CANONICAL (or you let an
 * unmeasured estimate back in), this test fails — by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { TOOL_DEFINITIONS, TOOL_PRESETS, serverInstructions } from './cli/commands/mcp.js';
import { LEAN_DEFAULT_PRESET } from './constants.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf-8');

/** The measured numbers published in docs/AGENT-BENCHMARKS.md, kept out of the README. */
const CANONICAL = {
  measuredDate: '2026-06-01',       // Round 2 (N=4) headline measurement
  reproveDate: '2026-06-03',        // Round 3 live re-prove (N=2)
  aggregateRoundTripsDelta: '26%',  // −26% round-trips, the co-headline
  smallRepoCostDelta: '43%',        // +43% on small/familiar repos (Round 1 published loss)
  deepCostRange: ['7%', '21%'],     // −7%→−21% on deep traces
  perRepo: ['25 → 16', '17 → 13', '13 → 11', '21 → 15', '10 → 9'], // round-trips wo→w
  // Round 3 (2026-06-03, N=2): deep win reproduced + small-repo task-dependence.
  round3: ['13%', '32%', '59%'],
};

/** Estimates retired in Spec 25 Phase A — must not reappear in shipped surfaces. */
const BANNED = ['15,000', '50,000', 'replaces 10+ file reads', '1–3k vs 15'];

describe('honesty contract (spec-25)', () => {
  const readme = read('README.md');

  it('README publishes no benchmark figure (measured numbers live in docs/AGENT-BENCHMARKS.md)', () => {
    // The README sells the product; the dated, reproducible measurements and their losses are
    // published in the benchmark doc, where they can carry their method and caveats.
    for (const figure of [CANONICAL.measuredDate, CANONICAL.reproveDate, ...CANONICAL.perRepo]) {
      expect(readme, `README must not cite benchmark figure "${figure}" without its method`).not.toContain(figure);
    }
  });

  it('no retired unproven estimate appears in README, skill, or install template', () => {
    const surfaces: Array<[string, string]> = [
      ['README.md', readme],
      ['skills/openlore-orient/SKILL.md', read('skills/openlore-orient/SKILL.md')],
      ['src/cli/install/templates/agent-instructions.md', read('src/cli/install/templates/agent-instructions.md')],
    ];
    for (const [name, text] of surfaces) {
      for (const banned of BANNED) {
        expect(text.includes(banned), `"${banned}" must not appear in ${name}`).toBe(false);
      }
    }
  });

  it('the honesty contract is written into the benchmark doc', () => {
    expect(read('docs/AGENT-BENCHMARKS.md')).toContain('Honesty contract');
  });
});

/**
 * mcp-quality — DefaultSurfaceCopyMatchesItsContents (change: reconcile-substrate-write-face).
 *
 * The default `substrate` preset holds the navigation core plus governance *reads*
 * (recall, verify_claim, blast_radius); it carries the READ face, not the write face
 * (remember, record_decision). "Both faces of the substrate" is therefore an over-claim
 * — the same defect class as a tool implying completeness it lacks (NoFalseCompleteness),
 * located in the most-read copy surface (the server `instructions`). This guard
 * bans that phrasing across every shipped surface WHILE the preset lacks the write face,
 * so the retired claim cannot silently rot back in. When step 2 lands the write face
 * (benchmark-gated, ADR-0023 process), `hasWriteFace` flips true and the ban lifts on its
 * own — the copy would then be truthful.
 */
describe('default-surface copy matches its contents (mcp-quality: DefaultSurfaceCopyMatchesItsContents)', () => {
  const substrate = TOOL_PRESETS[LEAN_DEFAULT_PRESET];
  const hasWriteFace = substrate.has('remember') && substrate.has('record_decision');

  // The over-claim: "both faces" / "both-faced" describing the reads-only default. Matched
  // case-insensitively with a space or hyphen so "both-faced" and "both faces" both trip it.
  const OVER_CLAIM = /both[ -]faces?|both-faced/i;

  // Every shipped surface that describes the default preset. The `--preset` help lives in
  // mcp.ts as a single-line commander option; the server instructions are generated directly.
  const DOC_SURFACES = [
    'README.md',
    'CLAUDE.md',
    'docs/install.md',
    'docs/agent-setup.md',
    'docs/cli-reference.md',
    'docs/mcp-tools.md',
  ];

  it('the substrate default holds governance reads only (guard premise)', () => {
    // If this fails, the write face landed — update the copy AND lift the ban below.
    expect(substrate.has('recall')).toBe(true);
    expect(hasWriteFace).toBe(false);
  });

  it('no shipped doc surface claims "both faces" while the preset is reads-only', () => {
    if (hasWriteFace) return; // write face landed → the claim would be truthful; ban lifts.
    for (const rel of DOC_SURFACES) {
      const text = read(rel);
      expect(OVER_CLAIM.test(text), `"both faces" over-claim must not appear in ${rel} while the substrate preset lacks the write face`).toBe(false);
    }
  });

  it('the default preset\'s server instructions describe what it holds, and never "both faces"', () => {
    const tools = TOOL_DEFINITIONS.filter(t => substrate.has(t.name));
    const instructions = serverInstructions(LEAN_DEFAULT_PRESET, tools);
    if (!hasWriteFace) expect(OVER_CLAIM.test(instructions), `the default instructions must not claim "both faces" while the substrate preset lacks the write face:\n${instructions}`).toBe(false);
    // Positive: the required words, and each of them true of the tools the preset holds.
    expect(instructions).toContain('the navigation core, spec preparation, and governance reads');
    for (const name of TOOL_PRESETS.navigation) expect(substrate.has(name), `navigation core tool ${name}`).toBe(true);
    for (const name of ['prepare_spec_generation', 'prepare_spec_repair', 'recall', 'verify_claim', 'blast_radius']) {
      expect(substrate.has(name), name).toBe(true);
      expect(instructions).toContain(name);
    }
  });

  it('the --preset help does not claim "both faces" and names the substrate default', () => {
    if (hasWriteFace) return;
    const mcpSrc = read('src/cli/commands/mcp.ts');
    const helpLine = mcpSrc.split('\n').find(l => l.includes(".option('--preset <name>'"));
    expect(helpLine, "expected a .option('--preset <name>', ...) line in mcp.ts").toBeDefined();
    expect(OVER_CLAIM.test(helpLine!), `the --preset help must not claim "both faces" while the substrate preset lacks the write face:\n${helpLine}`).toBe(false);
    // The declared default is interpolated from LEAN_DEFAULT_PRESET (the single source of
    // truth the code resolves through), not a hardcoded preset name that could drift.
    expect(helpLine!).toContain('${LEAN_DEFAULT_PRESET}');
  });
});
