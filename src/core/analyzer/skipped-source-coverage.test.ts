/**
 * The guard behind "every tool that reports a symbol as absent from the code graph names the
 * tracked source file it could not open" (change: index-committed-build-sources).
 *
 * The requirement is about EVERY such answer, and one that forgets is invisible: it returns the
 * bare "No function matching …", which reads as "there is no such function" and is the exact
 * failure the change exists to remove. So the answers are enumerated from the source and each one
 * must either go through `notFoundMessage` or be registered below with the reason it does not need
 * to — the same discipline `confidence-boundary.ts` applies to disclosure fields.
 *
 * What it does and does not see, stated so a reader does not over-trust it:
 *  - it reads a SIX-LINE window, because these messages are routinely split across lines by the
 *    formatter, and a one-line scan missed every one of them;
 *  - it looks at five field names (`error`, `reason`, `message`, `note`, `verdict`), because an
 *    `unverifiable` verdict carries its sentence in `reason` and `locate_symbol_span` carries its
 *    whole conclusion in `verdict: 'not-found'` with no sentence at all — the two shapes it was
 *    blind to, each of which hid a genuinely unwired answer;
 *  - it does NOT require an interpolation, so a constant message counts too;
 *  - it is still a TEXT scan. An answer whose phrase is none of the ones listed below, or that is
 *    assembled by a helper this file cannot name, is invisible to it. The second case covers the
 *    one helper everything routes through.
 */
import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { glob } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

/**
 * Phrases that make a "not found" answer one the skipped-source record cannot explain, each with
 * the reason. Anything else that says a named thing was not found must read the record.
 */
const NOT_A_SYMBOL_IN_THE_CORPUS: Record<string, string> = {
  'File not found':
    'the subject is a path the caller gave, not a symbol: the answer is that this file is not there',
  'Story file not found':
    'as above, a path the caller gave',
  'File not found in dependency graph':
    'as above, a path the caller gave',
  'Decision ${id} not found':
    'the subject is a decision record, which the walk never skips: decisions are not source files',
  'no ${language} parser is available':
    'the file was READ and named; the answer is about the parser, not about what the index holds',
  'the file has no definition with that name':
    'the file was read and parsed; the answer is about that one file, not about the corpus',
  'is ambiguous':
    'the symbol WAS found — more than once; the record says nothing about a name the index holds',
  "reason: 'index-missing'":
    'the subject is a PEER REPOSITORY on the interference board, not a symbol in this corpus',
  "reason: 'index-stale'":
    'as above, a peer repository',
  "reason: selectedKind === 'callee'":
    'the symbol was found; what is missing is the FOCUS inside it, so the record says nothing',
};

/** The phrases that make a sentence an answer about a named symbol the graph does not hold. */
const SAYS_ABSENT = [
  'not found',
  'not-found',
  'No function matching',
  'No indexed function matching',
  'is not indexed',
  'resolved to no functions',
  'Unknown "from" selector',
  'Unknown "to" selector',
];

/** A window of source that returns a symbol-not-found message, with where it is. */
interface Answer { file: string; line: number; text: string; wiring: string }

describe('every symbol-not-found answer reads the skipped-source record', () => {
  it('has no answer that returns a bare not-found message', async () => {
    const root = resolve(import.meta.dirname, '../../..');
    const answers: Answer[] = [];
    for await (const rel of glob('src/core/services/mcp-handlers/**/*.ts', { cwd: root })) {
      const file = relative(root, resolve(root, rel)).replace(/\\/g, '/');
      if (file.endsWith('.test.ts')) continue;
      const text = await readFile(resolve(root, rel), 'utf-8');
      const lines = text.split('\n');
      /** The line after the last answer found in THIS file; the wiring window starts no earlier. */
      let previousInFile = 0;
      lines.forEach((lineText, i) => {
        // The field name has to be on THIS line, so one window is attributed to one answer; the
        // sentence may run onto the next two.
        if (!/\b(?:error|reason|message|note|verdict):/.test(lineText)) return;
        const window = lines.slice(i, i + 6).join('\n');
        // An answer whose message says a NAMED symbol is not there. Not "has no body", not "no
        // call graph": those are answers about something else, and the record says nothing about
        // them.
        if (!SAYS_ABSENT.some(phrase => window.includes(phrase))) return;
        // The wiring may sit BEHIND the field — an answer that carries its conclusion in a
        // `verdict` computes the disclosure a few lines above the object literal — so what counts
        // as wired is looked for in a wider window than what counts as an answer.
        //
        // Bounded by the PREVIOUS answer, though, and that is load-bearing: two sibling answers
        // three lines apart (`pathfind.ts`'s `from` and `to` selectors, `graph.ts`'s pair) meant
        // one call satisfied both, so deleting the wiring from either left the guard green.
        // `previousInFile` is an INDEX into this file's lines, and it never reaches past `i`:
        // an answer whose own wiring is on its own line must still be able to see it.
        const back = Math.min(i, Math.max(previousInFile, i - 8, 0));
        const wiring = lines.slice(back, i + 8).join('\n');
        answers.push({ file: file.split('/').pop()!, line: i + 1, text: window, wiring });
        previousInFile = i + 1;
      });
    }
    // Non-vacuity: the enumeration must actually find the answers this change wired. Raised each
    // time the scan widened — 9, then 12 with the `reason:`-shaped `unverifiable` verdicts, then
    // 24 with `verdict:` and constant messages in view, and now to the real count, so a change
    // that stops SEEING a third of the answers fails here rather than passing a thinner sweep.
    expect(answers.length).toBeGreaterThanOrEqual(33);

    const bare = answers
      .filter(a => !a.wiring.includes('notFoundMessage'))
      .filter(a => !Object.keys(NOT_A_SYMBOL_IN_THE_CORPUS).some(phrase => a.text.includes(phrase)));

    expect(bare.map(a => `${a.file}:${a.line} ${a.text.split('\n')[0].trim()}`)).toEqual([]);
  });

  it('has a notFoundMessage that actually reads the record', async () => {
    // The scan above proves ROUTING, not reading: if `notFoundMessage` stopped consulting the
    // artifact, every answer would still "go through" it and the scan would stay green. This
    // pins the one place the reading happens.
    const root = resolve(import.meta.dirname, '../../..');
    const text = await readFile(resolve(root, 'src/core/analyzer/skipped-source.ts'), 'utf-8');
    const notFound = text.slice(text.indexOf('export async function notFoundMessage'));
    expect(notFound.slice(0, notFound.indexOf('\n}'))).toContain('skippedSourceNote');
    // And the body that `skippedSourceNote` delegates to must be the one that reads the artifact.
    // Asserted on THAT function's own body, not on the file: `loadSkippedSource` appears in the
    // file as its own export and in a comment, so a `buildNote` that returned a constant would
    // have satisfied a file-wide check.
    const build = text.slice(text.indexOf('async function buildNote('));
    expect(build.slice(0, build.indexOf('\n}'))).toContain('loadSkippedSource');
  });
});
