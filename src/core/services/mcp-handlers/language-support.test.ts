import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./utils.js', () => ({
  validateDirectory: vi.fn(async (d: string) => d),
  readCachedContext: vi.fn(),
  // The no-index verdict the real diagnosis returns when nothing is on disk.
  diagnoseIndexUnservable: vi.fn(async () => ({ error: 'No analysis found. Run analyze_codebase first.', notReady: true, reason: 'index-absent', remedy: 'openlore analyze' })),
}));
vi.mock('./parse-health-boundary.js', () => ({
  loadParseHealthReport: vi.fn(async () => null),
}));

import { computeGetLanguageSupport, type GetLanguageSupportResult } from './language-support.js';
import { readCachedContext } from './utils.js';
import { loadParseHealthReport } from './parse-health-boundary.js';
import { assertConclusionShape, TOOL_OUTPUT_CLASS } from './tool-contract.js';
import type { FunctionNode, SerializedCallGraph } from '../../analyzer/call-graph.js';

function node(over: Partial<FunctionNode> & { id: string; language: string }): FunctionNode {
  return {
    name: over.id, filePath: 'x', isAsync: false, startIndex: 0, endIndex: 1, fanIn: 0, fanOut: 0,
    ...over,
  };
}
function graph(nodes: FunctionNode[]): SerializedCallGraph {
  return { nodes, edges: [], classes: [], inheritanceEdges: [], hubFunctions: [], entryPoints: [], layerViolations: [],
    stats: { totalNodes: nodes.length, totalEdges: 0, avgFanIn: 0, avgFanOut: 0 } } as SerializedCallGraph;
}

beforeEach(() => vi.clearAllMocks());

const run = (input: Parameters<typeof computeGetLanguageSupport>[0]) =>
  computeGetLanguageSupport(input) as Promise<GetLanguageSupportResult>;

describe('get_language_support — named-language mode (pure registry, no analysis)', () => {
  it('returns the capability set for a known language', async () => {
    const res = await run({ directory: '/p', language: 'Go' });
    expect(res.mode).toBe('language');
    const view = res.languages[0];
    expect(view.language).toBe('Go');
    expect(view.known).toBe(true);
    expect(view.supported).toContain('callGraph');
    expect(view.supported).toContain('testDetection');
    expect(view.supported).toContain('cfgOverlay');
    expect(view.supported).toContain('typeInference');
    // Go HAS a style fingerprint (binding := vs var measured; naming-case enforced → null).
    expect(view.supported).toContain('styleFingerprint');
    expect(view.supported).toContain('imports');
    // named mode never reads the index
    expect(readCachedContext).not.toHaveBeenCalled();
  });

  it.each([
    ['Go', ['errorPropagation', 'crossServiceHttp']],
    ['Java', ['errorPropagation']],
    ['C#', ['errorPropagation']],
    ['Kotlin', ['cfgOverlay', 'typeInference']],
    ['Dart', ['cfgOverlay', 'typeInference']],
    ['Swift', ['cfgOverlay']],
    ['Scala', ['cfgOverlay']],
  ] as const)('%s exposes every widened capability through the user-facing matrix', async (language, capabilities) => {
    const res = await run({ directory: '/p', language });
    const view = res.languages[0];
    expect(view.known).toBe(true);
    for (const capability of capabilities) expect(view.supported).toContain(capability);
    expect(readCachedContext).not.toHaveBeenCalled();
  });

  it('fail-soft: an unknown language is labeled, not errored', async () => {
    const res = await run({ directory: '/p', language: 'Haskell' });
    const view = res.languages[0];
    expect(view.known).toBe(false);
    expect(view.supported).toEqual([]);
    expect(res.summary).toMatch(/not a recognized language/i);
  });

  it('resolves a language name case-insensitively + trims (go / GO / " Go " → Go)', async () => {
    for (const input of ['go', 'GO', ' Go ', 'gO']) {
      const view = (await run({ directory: '/p', language: input })).languages[0];
      expect(view.known, `${JSON.stringify(input)} should resolve to Go`).toBe(true);
      expect(view.language).toBe('Go');
      expect(view.supported).toContain('callGraph');
    }
    // multi-word IaC tag resolves case-insensitively too
    expect((await run({ directory: '/p', language: 'docker compose' })).languages[0].language).toBe('Docker Compose');
  });

  it('recognizes an SFC extension and names its supported extraction scope', async () => {
    const view = (await run({ directory: '/p', language: '.svelte' })).languages[0];
    expect(view.language).toBe('Svelte');
    expect(view.known).toBe(true);
    expect(view.container?.extraction).toBe('script-blocks');
    expect(view.supported).toContain('callGraph');
    expect(view.supported).toContain('cfgOverlay');
    expect(view.container?.capabilities).toEqual(view.supported);
    expect(view.container?.limitations).toContain('Svelte reactive statements');
  });
});

describe('get_language_support — repo mode (coverage over detected languages)', () => {
  it('reports a supported language whose runtime grammar produced zero graph nodes', async () => {
    vi.mocked(readCachedContext).mockResolvedValue({ callGraph: graph([]) } as never);
    vi.mocked(loadParseHealthReport).mockResolvedValue({
      version: 1, totalDegradedFiles: 0, totalErrorRegions: 0, byLanguage: [], topFiles: [], files: [],
      grammarUnavailable: [{
        language: 'TypeScript', fileCount: 4, reason: 'load-failure', detail: 'missing grammar',
      }],
    });

    const res = await run({ directory: '/p' });

    expect(res.detectedLanguages).toEqual(['TypeScript']);
    expect(res.languages[0]).toMatchObject({
      language: 'TypeScript',
      detectedInRepo: true,
      grammarStatus: 'unavailable',
    });
    expect(res.languages[0].supported).toContain('callGraph');
    expect(res.parseHealth?.grammarUnavailable?.[0]).toContain('4 files indexed for search but not graphed');
  });
  it('claims ffiBridges only when the other side of a bridge is in the repository (change: add-ffi-boundary-edges)', async () => {
    // An earlier test may leave a queued one-shot value: start from a clean mock.
    vi.mocked(readCachedContext).mockReset();
    vi.mocked(loadParseHealthReport).mockReset();
    vi.mocked(readCachedContext).mockResolvedValue({ callGraph: graph([node({ id: 'r', language: 'Rust' })]) } as never);
    const rustOnly = await run({ directory: '/p' });
    expect(rustOnly.languages[0].supported).not.toContain('ffiBridges');
    expect(rustOnly.languages[0].unsupported).toContain('ffiBridges');
    vi.mocked(readCachedContext).mockResolvedValue({ callGraph: graph([node({ id: 'r', language: 'Rust' }), node({ id: 't', language: 'TypeScript' })]) } as never);
    const both = await run({ directory: '/p' });
    expect(both.languages.map(l => [l.language, l.supported.includes('ffiBridges')])).toEqual([['Rust', true], ['TypeScript', true]]);
  });

  it('reports the matrix over the languages detected in the index', async () => {
    vi.mocked(readCachedContext).mockResolvedValue({
      callGraph: graph([
        node({ id: 'a', language: 'TypeScript' }),
        node({ id: 'b', language: 'Go' }),
        node({ id: 'c', language: 'Kotlin' }),
        node({ id: 'ext', language: 'TypeScript', isExternal: true }), // excluded
        node({ id: 'u', language: 'unknown' }), // excluded
      ]),
    } as never);
    const res = await run({ directory: '/p' });
    expect(res.mode).toBe('repo');
    expect(res.detectedLanguages).toEqual(['Go', 'Kotlin', 'TypeScript']); // sorted, ext/unknown dropped
    const kotlin = res.languages.find(l => l.language === 'Kotlin')!;
    // Kotlin's widened overlays are derived from the live CFG/type-inference registries.
    expect(kotlin.supported).toContain('callGraph');
    expect(kotlin.supported).toContain('cfgOverlay');
    expect(kotlin.supported).toContain('typeInference');
    expect(kotlin.detectedInRepo).toBe(true);
  });

  it('includes script-container formats from the persisted boundary record', async () => {
    vi.mocked(readCachedContext).mockResolvedValue({ callGraph: graph([]) } as never);
    vi.mocked(loadParseHealthReport).mockResolvedValue({
      version: 1, totalDegradedFiles: 0, totalErrorRegions: 0, byLanguage: [], topFiles: [], files: [],
      scriptContainers: [{
        format: 'Astro', extension: '.astro', fileCount: 1, scriptBlockCount: 1,
        extractedScriptBlockCount: 1,
        limitations: ['template expressions', 'framework macros', 'Svelte reactive statements'],
        files: [{ filePath: 'src/Page.astro', format: 'Astro', scriptBlockCount: 1, extractedScriptBlockCount: 1 }],
      }],
    });
    const res = await run({ directory: '/p' });
    expect(res.detectedLanguages).toEqual(['Astro']);
    expect(res.languages[0].container?.extraction).toBe('script-blocks');
  });

  it('errors when no analysis is cached (repo mode)', async () => {
    vi.mocked(readCachedContext).mockResolvedValue(null as never);
    const res = await computeGetLanguageSupport({ directory: '/p' });
    expect(res).toHaveProperty('error');
  });

  it('discloses a memory-pressure degradation even when totalDegradedFiles is 0 (change: make-analyze-scale-to-any-repo)', async () => {
    vi.mocked(readCachedContext).mockResolvedValue({
      callGraph: graph([node({ id: 'a', language: 'TypeScript' })]),
    } as never);
    // A shed CFG overlay: a cleanly-parsing repo (zero degraded files) that nonetheless reduced
    // coverage. The "looks clean" block must NOT hide it.
    vi.mocked(loadParseHealthReport).mockResolvedValue({
      version: 1, totalDegradedFiles: 0, totalErrorRegions: 0, byLanguage: [], topFiles: [], files: [],
      memoryDegradation: {
        tier: 'shed-overlay', shed: ['cfg-overlay'],
        estimatedBytes: 3_000_000_000, availableHeapBytes: 2_000_000_000,
      },
    } as never);
    const res = await run({ directory: '/p' });
    expect(res.parseHealth?.memoryPressure).toContain('Reduced under memory pressure');
    expect(res.parseHealth?.memoryPressure).toContain('CFG/def-use overlay');
  });

  it('a docs-only / zero-detected repo returns NO languages (not the whole registry)', async () => {
    vi.mocked(readCachedContext).mockResolvedValue({ callGraph: graph([]) } as never);
    const res = await run({ directory: '/p' });
    expect(res.detectedLanguages).toEqual([]);
    // Regression guard: the languages[] array must NOT contradict detectedLanguages by
    // expanding to all ~30 registry languages falsely marked detectedInRepo:true.
    expect(res.languages).toEqual([]);
    expect(res.summary).toMatch(/No languages detected/i);
  });
});

describe('get_language_support — contract', () => {
  it('is classified as a conclusion tool', () => {
    expect(TOOL_OUTPUT_CLASS.get_language_support).toBe('conclusion');
  });

  it('passes the conclusion-over-graph shape contract', async () => {
    const res = await run({ directory: '/p', language: 'Rust' });
    expect(() => assertConclusionShape('get_language_support', res)).not.toThrow();
    expect(res.disclosure).toMatch(/fail-soft/i);
    expect(res.capabilities.length).toBeGreaterThan(0);
    expect(res.capabilities).toContainEqual(expect.objectContaining({ name: 'testDetection' }));
  });
});
