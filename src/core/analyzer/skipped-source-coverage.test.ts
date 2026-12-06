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
 *  - it reads a THREE-LINE window, because these messages are routinely split across lines by the
 *    formatter, and a one-line scan missed every one of them;
 *  - it looks at four field names (`error`, `reason`, `message`, `note`), because an `unverifiable`
 *    verdict carries its sentence in `reason`, not `error` — the shape it was blind to first;
 *  - it is a TEXT scan. An answer assembled from a constant defined elsewhere, or returned by a
 *    helper this file cannot name, is invisible to it. The second case below covers the one
 *    helper everything routes through.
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
};

/** The phrases that make a sentence an answer about a named symbol the graph does not hold. */
const SAYS_ABSENT = [
  'not found',
  'No function matching',
  'No indexed function matching',
  'resolved to no functions',
  'Unknown "from" selector',
  'Unknown "to" selector',
];

/** A window of source that returns a symbol-not-found message, with where it is. */
interface Answer { file: string; line: number; text: string }

describe('every symbol-not-found answer reads the skipped-source record', () => {
  it('has no answer that returns a bare not-found message', async () => {
    const root = resolve(import.meta.dirname, '../../..');
    const answers: Answer[] = [];
    for await (const rel of glob('src/core/services/mcp-handlers/**/*.ts', { cwd: root })) {
      const file = relative(root, resolve(root, rel)).replace(/\\/g, '/');
      if (file.endsWith('.test.ts')) continue;
      const text = await readFile(resolve(root, rel), 'utf-8');
      const lines = text.split('\n');
      lines.forEach((lineText, i) => {
        // The field name has to be on THIS line, so one window is attributed to one answer; the
        // sentence may run onto the next two.
        if (!/\b(?:error|reason|message|note):/.test(lineText)) return;
        const window = lines.slice(i, i + 3).join('\n');
        // An answer whose message says a NAMED symbol is not there. Not "has no body", not "no
        // call graph": those are answers about something else, and the record says nothing about
        // them.
        if (!/\$\{/.test(window)) return;
        if (!SAYS_ABSENT.some(phrase => window.includes(phrase))) return;
        answers.push({ file: file.split('/').pop()!, line: i + 1, text: window });
      });
    }
    // Non-vacuity: the enumeration must actually find the answers this change wired. Raised from
    // 9 when the `reason:`-shaped `unverifiable` verdicts came into view.
    expect(answers.length).toBeGreaterThanOrEqual(12);

    const bare = answers
      .filter(a => !a.text.includes('notFoundMessage'))
      .filter(a => !Object.keys(NOT_A_SYMBOL_IN_THE_CORPUS).some(phrase => a.text.includes(phrase)));

    expect(bare.map(a => `${a.file}:${a.line} ${a.text.split('\n')[0].trim()}`)).toEqual([]);
  });

  it('has a notFoundMessage that actually reads the record', async () => {
    // The scan above proves ROUTING, not reading: if `notFoundMessage` stopped consulting the
    // artifact, every answer would still "go through" it and the scan would stay green. This
    // pins the one place the reading happens.
    const root = resolve(import.meta.dirname, '../../..');
    const text = await readFile(resolve(root, 'src/core/analyzer/skipped-source.ts'), 'utf-8');
    const body = text.slice(text.indexOf('export async function notFoundMessage'));
    expect(body).toContain('skippedSourceNote');
    expect(text).toContain('loadSkippedSource');
  });
});
