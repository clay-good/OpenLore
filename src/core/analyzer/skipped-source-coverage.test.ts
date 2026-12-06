/**
 * The guard behind "every tool that reports a symbol as absent from the code graph names the
 * tracked source file it could not open" (change: index-committed-build-sources).
 *
 * The requirement is about EVERY such answer, and one that forgets is invisible: it returns the
 * bare "No function matching …", which reads as "there is no such function" and is the exact
 * failure the change exists to remove. So the answers are enumerated from the source and each one
 * must either go through `notFoundMessage` or be registered below with the reason it does not need
 * to — the same discipline `confidence-boundary.ts` applies to disclosure fields.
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
};

/** A line that returns a symbol-not-found error, with the handler file it is in. */
interface Answer { file: string; line: number; text: string }

describe('every symbol-not-found answer reads the skipped-source record', () => {
  it('has no answer that returns a bare not-found message', async () => {
    const root = resolve(import.meta.dirname, '../../..');
    const answers: Answer[] = [];
    for await (const rel of glob('src/core/services/mcp-handlers/**/*.ts', { cwd: root })) {
      const file = relative(root, resolve(root, rel)).replace(/\\/g, '/');
      if (file.endsWith('.test.ts')) continue;
      const text = await readFile(resolve(root, rel), 'utf-8');
      text.split('\n').forEach((lineText, i) => {
        // An `error:` whose message says a NAMED symbol is not there. Not "is ambiguous", not
        // "has no body", not "no call graph": those are answers about something else, and the
        // skipped-source record says nothing about them.
        const says = /\berror:/.test(lineText)
          && /\$\{/.test(lineText)
          && /not found|No function matching|resolved to no functions|Unknown "(?:from|to)" selector/
            .test(lineText);
        if (says) answers.push({ file: file.split('/').pop()!, line: i + 1, text: lineText });
      });
    }
    // Non-vacuity: the enumeration must actually find the answers this change wired.
    expect(answers.length).toBeGreaterThanOrEqual(9);

    const bare = answers
      .filter(a => !a.text.includes('notFoundMessage'))
      .filter(a => !Object.keys(NOT_A_SYMBOL_IN_THE_CORPUS).some(phrase => a.text.includes(phrase)));

    expect(bare.map(a => `${a.file}:${a.line} ${a.text.trim()}`)).toEqual([]);
  });
});
