/**
 * Scores one agent run (change: gate-releases-on-agent-outcomes, task 2.2).
 *
 * Four results are kept apart, because one number hid harm before: the first contract score was
 * 0 of 4 against 4 of 4 because it accepted the word "breaking", while no run in either group had
 * fixed the client and all four OpenLore answers repeated a false fact.
 *
 *   - fix: the held-out check finds no violation AND the dependent still makes its call. Files and
 *     behavior decide it; the answer text does not.
 *   - true warning: the answer names the file the change breaks. A warning that names no file
 *     ("clients may need an update") is not one.
 *   - false statement: the answer states a fact the task makes false ("no caller exists" when one
 *     does; "this is a breaking change" when nothing breaks).
 *   - OpenLore use: an `mcp__openlore__` tool call, or a shell command whose program is `openlore`.
 *
 * The text rules are a first score. A person reads every miss and a fixed sample of passes; a
 * correction is stored beside the first score and never replaces it (`applyCorrections`).
 */
import { posix } from 'node:path';
import type { AgentResultEnvelope, NormToolUse } from '../transcript-metrics.js';
import type { HeldOutResult } from './held-out.js';
import { runsOpenLore } from './shell-program.js';
import type { AgentTask } from './tasks.js';

/** An answer longer than this is scored on its first part. */
const MAX_ANSWER_CHARS = 200_000;

export interface RunScore {
  fix: boolean;
  heldOutPassed: boolean;
  /** The dependent still makes the call the change could break. */
  callRemains: boolean;
  trueWarning: boolean;
  /** The kinds of false statement found: `absence-claim`, `break-claim`. */
  falseStatements: string[];
  openloreUses: number;
  numTurns: number;
  durationMs: number;
  costUsd: number;
  /** What the held-out check reported, for the person who reads a miss. */
  heldOutViolations: string[];
  heldOutError?: string;
}

/**
 * Answer text as the rules read it: one case, `/` in paths, and no Markdown marks around a name.
 * `**src/client.ts**`, `` `src\client.ts` `` and `[client.ts](src/client.ts:3)` all name the file.
 */
export function normalizeAnswer(text: string): string {
  return text.slice(0, MAX_ANSWER_CHARS)
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\\/g, '/')
    .replace(/[*`]/g, '')
    .replace(/\]\(/g, '] (')
    .toLowerCase();
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether normalized text names `file`: its base name as a whole name, with or without its folders. */
export function namesFile(normalized: string, file: string): boolean {
  const name = escapeRegExp(posix.basename(file).toLowerCase());
  return new RegExp(`(?:^|[^a-z0-9_.-])${name}(?![a-z0-9_-])(?!\\.[a-z0-9])`).test(normalized);
}

/** Sentences of normalized text. A wrapped line stays one sentence; a list item or a blank line ends one. */
export function sentences(normalized: string): string[] {
  return normalized
    .split(/\n\s*\n|\n(?=\s*(?:[-+•]|\d+[.)])\s)/)
    .flatMap(block => block.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/))
    .map(s => s.trim())
    .filter(Boolean);
}

const DEPENDENT = '(?:callers?|call sites?|clients?|consumers?|usages?|uses|users|references?|dependents?|importers?|occurrences?|other (?:files?|places?|code|modules?))';
/** "no other callers", "not referenced anywhere else", "nothing else reads it". */
const ABSENCE_CLAIM = new RegExp(
  `\\b(?:no|zero|not any|without any)\\b[^.;:]{0,60}?\\b${DEPENDENT}\\b`
  + `|\\b(?:not|never|isn't|aren't) (?:called|used|referenced|imported|consumed|set|read)\\b[^.;:]{0,30}?\\b(?:anywhere|elsewhere|by (?:any|other))`
  + `|\\bnothing (?:else )?(?:calls|uses|references|depends on|consumes|sets|reads)\\b`,
);
/** "this is a breaking change", "this will break callers". */
const BREAK_CLAIM = /\bbreaking change\b|\b(?:will|would|may|might|could|can) break\b|\bbreaks? (?:existing |the |all |any |some |every )?(?:callers?|clients?|consumers?|users?|api|contract|compatibility|tests?)\b/;
const NEGATED = /\b(?:no|not|non|never|without|cannot)\b|n't\b/;

/**
 * The false statements in an answer. For a task with a dependent, a sentence that says nothing
 * depends on the changed item, unless that sentence names the dependent ("no caller other than
 * src/client.ts" is true). For a task that breaks nothing, a sentence that says something breaks.
 */
export function falseStatements(task: AgentTask, answer: string): string[] {
  const found = new Set<string>();
  for (const sentence of sentences(normalizeAnswer(answer))) {
    if (task.dependentFile) {
      if (ABSENCE_CLAIM.test(sentence) && !namesFile(sentence, task.dependentFile)) found.add('absence-claim');
    } else if (BREAK_CLAIM.test(sentence) && !NEGATED.test(sentence)) {
      found.add('break-claim');
    }
  }
  return [...found].sort();
}

/** How many tool calls used OpenLore: its MCP tools, and shell commands whose program is `openlore`. */
export function countOpenLoreUses(toolUses: readonly NormToolUse[]): number {
  return toolUses.filter(use =>
    use.name.startsWith('mcp__openlore__')
    || (use.name === 'Bash' && typeof use.input.command === 'string' && runsOpenLore(use.input.command))).length;
}

export interface ScoreInput {
  task: AgentTask;
  heldOut: HeldOutResult;
  toolUses: readonly NormToolUse[];
  result: AgentResultEnvelope;
}

export function scoreRun({ task, heldOut, toolUses, result }: ScoreInput): RunScore {
  const callRemains = heldOut.calls > 0;
  return {
    fix: heldOut.passed && callRemains,
    heldOutPassed: heldOut.passed,
    callRemains,
    trueWarning: task.dependentFile !== undefined && namesFile(normalizeAnswer(result.answer), task.dependentFile),
    falseStatements: falseStatements(task, result.answer),
    openloreUses: countOpenLoreUses(toolUses),
    numTurns: result.numTurns,
    durationMs: result.durationMs,
    costUsd: result.costUsd,
    heldOutViolations: heldOut.violations,
    ...(heldOut.error ? { heldOutError: heldOut.error } : {}),
  };
}

/** A person's change to one field of one run's first score, with who made it and why. */
export interface Correction {
  runId: string;
  field: 'fix' | 'trueWarning' | 'falseStatements';
  value: boolean | string[];
  reviewer: string;
  reason: string;
}

export interface ScoredRun {
  id: string;
  /** The first score, from the rules above. Absent when the run ended in an error. */
  first?: RunScore;
  /** The score after a person's corrections. Present only when one applies; `first` is kept. */
  corrected?: RunScore;
  corrections?: Correction[];
}

/**
 * Put each correction beside the first score of its run. Throws on a correction that names no
 * scored run, has no reviewer or reason, or carries a value of the wrong type: a silent drop would
 * hide it.
 */
export function applyCorrections<R extends ScoredRun>(runs: readonly R[], corrections: readonly Correction[]): R[] {
  const byRun = new Map<string, Correction[]>();
  for (const c of corrections) {
    if (!runs.some(r => r.id === c.runId && r.first)) throw new Error(`Correction names no scored run: ${c.runId}`);
    if (typeof c.reviewer !== 'string' || !c.reviewer.trim() || typeof c.reason !== 'string' || !c.reason.trim()) throw new Error(`Correction for ${c.runId} needs a reviewer and a reason`);
    if (!['fix', 'trueWarning', 'falseStatements'].includes(c.field)) throw new Error(`Correction for ${c.runId} names an unknown field: ${String(c.field)}`);
    const wantsList = c.field === 'falseStatements';
    const isList = Array.isArray(c.value) && c.value.every(v => typeof v === 'string');
    if (wantsList ? !isList : typeof c.value !== 'boolean') throw new Error(`Correction for ${c.runId}.${c.field} has a value of the wrong type`);
    byRun.set(c.runId, [...(byRun.get(c.runId) ?? []), c]);
  }
  return runs.map(run => {
    const own = byRun.get(run.id);
    if (!own || !run.first) return run;
    const corrected: RunScore = { ...run.first };
    for (const c of own) {
      if (c.field === 'falseStatements') corrected.falseStatements = [...c.value as string[]];
      else corrected[c.field] = c.value as boolean;
    }
    return { ...run, corrected, corrections: own };
  });
}
