/**
 * Trust bar (ROADMAP "Fix first"): `openlore analyze --output <dir in the repository>` always failed
 * with "Source files changed during analysis publication", because the run's progress file is
 * written beside the output (`runtime/` at the repository root) and the source fingerprint read it.
 */
import { describe, it, expect } from 'vitest';
import { analysisGeneratedExcludes } from './analysis-core.js';

describe('analysisGeneratedExcludes', () => {
  it('the default output keeps exactly the patterns it had, so no existing index changes hash', () => {
    expect(analysisGeneratedExcludes('/repo', '/repo/.openlore/analysis')).toEqual(['.openlore/analysis/**', 'openspec/**']);
  });

  it('an output inside the repository also excludes the run files written beside it, and only those', () => {
    const p = analysisGeneratedExcludes('/repo', '/repo/myout');
    expect(p).toContain('myout/**');
    expect(p).toContain('runtime/analysis-progress.json');
    expect(p).toContain('runtime/*.lock');
    // A source folder named `runtime` is still read.
    expect(p).not.toContain('runtime/**');
  });

  it('a relative output is resolved against the repository, not the process directory', () => {
    expect(analysisGeneratedExcludes('/repo', 'myout')).toContain('myout/**');
  });
});
