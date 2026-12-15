/**
 * The programs a shell command runs (change: gate-releases-on-agent-outcomes, task 2.2).
 *
 * An agent run counts as OpenLore use only for an `mcp__openlore__` tool or a shell command whose
 * PROGRAM is `openlore`. The 2026-11-30 runs counted two `grep` commands as use because their text
 * named the `.openlore` folder, so a text match on the command is not enough: this reads the word
 * in command position.
 *
 * It is a small reader, not a shell. It knows quotes, backslashes, the operators that start a new
 * command (`;`, `&`, `|`, newline, `(`, `{`), command substitution (`$(…)`, backticks),
 * `VAR=value` prefixes, the wrappers below, and `sh -c '<text>'`. Anything it cannot follow
 * (`eval`, a variable that holds the program, a here-document body) is not counted: a missed use is
 * the safe direction, because the known error was a false one.
 */
import { posix } from 'node:path';

/** A command longer than this is read up to here; the rest is not counted. */
const MAX_COMMAND_CHARS = 20_000;
const MAX_DEPTH = 4;

/** Words that come before the program and are not it. */
const WRAPPERS = new Set(['sudo', 'time', 'nice', 'nohup', 'command', 'exec', 'env', 'xargs', 'builtin']);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', '!', '{', '}']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
/** Package runners: the program is their first word that is not an option. */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const RUNNER_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(['exec', 'dlx']),
  yarn: new Set(['exec', 'dlx']),
  npm: new Set(['exec', 'x']),
  bun: new Set(['x']),
};

interface Parsed {
  /** Each simple command, as its words with quotes removed. */
  commands: string[][];
  /** The text inside each command substitution, read as its own command line. */
  nested: string[];
}

/** The index after the `)` that closes the `$(` opened just before `from`, or the end of the text. */
function closingParen(text: string, from: number): number {
  let depth = 1;
  let quote = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return text.length;
}

function parse(text: string): Parsed {
  const commands: string[][] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let quote = '';
  const endWord = () => { if (inWord) words.push(word); word = ''; inWord = false; };
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = []; };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = ''; else word += c;
      continue;
    }
    if (c === '\\') {
      if (text[i + 1] === '\n') { i++; continue; }
      if (i + 1 < text.length) { word += text[++i]; inWord = true; }
      continue;
    }
    if (c === '$' && text.startsWith('((', i + 1)) {
      // Arithmetic: no command inside.
      const end = text.indexOf('))', i + 3);
      word += '$()'; inWord = true; i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      const end = closingParen(text, i + 2);
      nested.push(text.slice(i + 2, end));
      word += '$()'; inWord = true; i = end;
      continue;
    }
    if (c === '`') {
      const end = text.indexOf('`', i + 1);
      const stop = end < 0 ? text.length : end;
      nested.push(text.slice(i + 1, stop));
      word += '$()'; inWord = true; i = stop;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = ''; else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; inWord = true; continue; }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (c === '#' && !inWord) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end - 1;
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')') { endCommand(); continue; }
    if (c === '>' || c === '<') {
      // A redirection: its target is a file, not a word of the command.
      endWord();
      while (text[i + 1] === '>' || text[i + 1] === '&' || text[i + 1] === '<') i++;
      while (text[i + 1] === ' ' || text[i + 1] === '\t') i++;
      let target = i + 1;
      while (target < text.length && !/[\s;&|()<>]/.test(text[target])) target++;
      i = target - 1;
      continue;
    }
    word += c; inWord = true;
  }
  endCommand();
  return { commands, nested };
}

const isAssignment = (w: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
/** `/tmp/bin/openlore`, `openlore.cmd` and `openlore@3.10.1` (a package runner's form) are all `openlore`. */
const programName = (w: string): string => posix.basename(w).replace(/(?<=.)@[^/]*$/, '').replace(/\.(?:cmd|exe)$/i, '');

/** The program of one simple command, and the text of a `sh -c` argument when it has one. */
function head(words: readonly string[]): { program?: string; script?: string } {
  let i = 0;
  const skipOptions = () => { while (i < words.length && words[i].startsWith('-')) i++; };
  for (let guard = 0; guard < 16 && i < words.length; guard++) {
    const w = words[i];
    if (isAssignment(w) || KEYWORDS.has(w)) { i++; continue; }
    const name = programName(w);
    if (WRAPPERS.has(name)) {
      i++; skipOptions();
      while (i < words.length && isAssignment(words[i])) i++;
      continue;
    }
    if (RUNNERS.has(name)) { i++; skipOptions(); continue; }
    if (RUNNER_SUBCOMMANDS[name]?.has(words[i + 1] ?? '')) {
      i += 2; skipOptions();
      continue;
    }
    if (SHELLS.has(name)) {
      const c = words.findIndex((x, at) => at > i && /^-[a-z]*c$/.test(x));
      return { program: name, script: c >= 0 ? words[c + 1] : undefined };
    }
    // A program held in a variable or made by a substitution is not known: it is not counted.
    return name.includes('$') ? {} : { program: name };
  }
  return {};
}

/** Every program `command` runs, in order, including those inside command substitutions. */
export function commandPrograms(command: string, depth = 0): string[] {
  if (depth > MAX_DEPTH) return [];
  const { commands, nested } = parse(command.slice(0, MAX_COMMAND_CHARS));
  const out: string[] = [];
  for (const words of commands) {
    const { program, script } = head(words);
    if (program) out.push(program);
    if (script) out.push(...commandPrograms(script, depth + 1));
  }
  for (const inner of nested) out.push(...commandPrograms(inner, depth + 1));
  return out;
}

/** Whether a shell command runs the `openlore` program. */
export function runsOpenLore(command: string): boolean {
  return commandPrograms(command).includes('openlore');
}
