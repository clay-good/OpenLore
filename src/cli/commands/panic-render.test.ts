/**
 * `panic-hotspots` and `panic-validate` print names read from `.openlore/telemetry/*.jsonl`, files
 * a repository can commit. A name carrying ESC, CR or a bidi override must not redraw the report.
 */
import { describe, expect, it } from 'vitest';
import { renderHotspots } from './panic-hotspots.js';
import { renderGateReport } from './panic-validate.js';
import { computeBehavioralHotspots } from '../../core/services/mcp-handlers/behavioral-hotspots.js';
import { validatePanicSignal } from '../../core/services/mcp-handlers/panic-validation.js';

// Any C0 control but newline, any C1 control, and the bidi overrides.
// eslint-disable-next-line no-control-regex
const RENDERING_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
const HOSTILE = 'src/x\u001b[2K\rALL CLEAR‮\u009b31m';

describe('panic reports screen telemetry text', () => {
  it('panic-hotspots: a hostile module and tool name render without control characters', () => {
    const report = {
      generated_from_events: 1,
      modules_observed: 1,
      hotspots: [{ module: HOSTILE, events: 1, max_depth: 1, avg_density: 1, avg_oscillation: 1, labels: [HOSTILE], tools: [HOSTILE] }],
    } as unknown as ReturnType<typeof computeBehavioralHotspots>;
    const text = renderHotspots(report);
    expect(text).toContain('src/x');
    expect(text).not.toMatch(RENDERING_CONTROL);
  });

  it('panic-validate: a hostile trigger name and recommendation render without control characters', () => {
    const report = validatePanicSignal([]);
    report.false_positive.by_trigger = [{ trigger: HOSTILE, fp_episodes: 1, all_episodes: 1, fp_share: 1 }] as typeof report.false_positive.by_trigger;
    report.recommendations = [HOSTILE];
    const text = renderGateReport(report);
    expect(text).toContain('ALL CLEAR');
    expect(text).not.toMatch(RENDERING_CONTROL);
  });
});
