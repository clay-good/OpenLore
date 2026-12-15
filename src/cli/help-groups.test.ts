/**
 * Tests for job-grouped `openlore --help` (change: refine-happy-path-and-defaults /
 * CommandSurfaceGroupedByJob). Verifies the Commands section is grouped by job, that
 * every command stays visible (uncategorized commands fall to "Other", never hidden),
 * and that the grouping data is internally consistent.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { COMMAND_GROUPS, HIDDEN_PLUMBING_COMMANDS, groupForCommand, applyJobGroupedHelp } from './help-groups.js';

function renderHelp(commandNames: string[]): string {
  const program = new Command('openlore');
  for (const name of commandNames) {
    program.command(name).description(`does ${name}`);
  }
  applyJobGroupedHelp(program);
  return program.helpInformation();
}

describe('help-groups', () => {
  it('has no duplicate command name across groups', () => {
    const all = COMMAND_GROUPS.flatMap((g) => g.commands);
    expect(new Set(all).size).toBe(all.length);
  });

  it('maps known commands to their job group and unknowns to Other', () => {
    expect(groupForCommand('install')).toBe('Set up & run');
    expect(groupForCommand('orient')).toBe('Navigate the code');
    expect(groupForCommand('enforce')).toBe('Govern a change');
    expect(groupForCommand('panic-validate')).toBe('Advanced / experimental');
    expect(groupForCommand('federation')).toBe('Multi-repo & sharing');
    expect(groupForCommand('features')).toBe('Set up & run');
    expect(groupForCommand('totally-new-command')).toBe('Other');
  });

  it('renders the Commands section grouped by job, in declared order', () => {
    const help = renderHelp(['install', 'orient', 'enforce', 'panic-validate']);
    expect(help).toContain('Set up & run');
    expect(help).toContain('Navigate the code');
    expect(help).toContain('Govern a change');
    expect(help).toContain('Advanced / experimental');
    // Order: set-up group header precedes the govern group header.
    expect(help.indexOf('Set up & run')).toBeLessThan(help.indexOf('Govern a change'));
    // A command renders under its group.
    expect(help).toMatch(/Navigate the code[\s\S]*orient/);
  });

  it('orders groups by job regardless of the order commands were registered', () => {
    // Commander emits help groups in subcommand-registration order; the ordering
    // override must impose the declared job order instead. Register backwards to prove it.
    const help = renderHelp(['panic-validate', 'enforce', 'orient', 'install']);
    const order = ['Set up & run:', 'Navigate the code:', 'Govern a change:', 'Advanced / experimental:'];
    const positions = order.map((h) => help.indexOf(h));
    expect(positions.every((p) => p !== -1)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('orders commands WITHIN a group by declared order, not registration order', () => {
    // `install` is the front door: declared first in "Set up & run" but registered late
    // in index.ts. Registration order must not demote it.
    const help = renderHelp(['doctor', 'analyze', 'install', 'init']);
    expect(help.indexOf('install')).toBeLessThan(help.indexOf('init'));
    expect(help.indexOf('init')).toBeLessThan(help.indexOf('analyze'));
    expect(help.indexOf('analyze')).toBeLessThan(help.indexOf('doctor'));
  });

  it('never hides a command: an uncategorized command falls under Other', () => {
    const help = renderHelp(['install', 'brand-new-cmd']);
    expect(help).toContain('brand-new-cmd');
    expect(help).toMatch(/Other:[\s\S]*brand-new-cmd/);
  });

  it('puts the built-in help command in Other rather than its own stray section', () => {
    // Commander creates `help [command]` lazily, so it never appears in program.commands
    // and is only grouped via the default command group.
    const help = renderHelp(['install']);
    expect(help).toMatch(/Other:[\s\S]*help \[command\]/);
    // No leftover ungrouped "Commands:" section.
    expect(help).not.toMatch(/^Commands:$/m);
  });

  it('places every group title last-to-first without dropping any command', () => {
    const names = COMMAND_GROUPS.flatMap((g) => g.commands);
    const help = renderHelp(names);
    for (const name of names) {
      expect(help).toContain(name);
    }
  });

  it('omits a group header when no command in it is present', () => {
    const help = renderHelp(['install']); // only a Set-up command
    expect(help).toContain('Set up & run');
    expect(help).not.toContain('Govern a change');
    expect(help).not.toContain('Advanced / experimental');
  });

  it('leaves the usage and options sections to Commander, ungrouped and unreordered', () => {
    const program = new Command('openlore');
    program.option('-q, --quiet', 'minimal output');
    program.command('install').description('set up');
    applyJobGroupedHelp(program);
    const help = program.helpInformation();
    expect(help).toMatch(/Usage: openlore/);
    expect(help).toContain('Options:');
    expect(help).toContain('--quiet');
  });
});

/**
 * The real program (change: curate-product-surface / PlumbingCommandsAreHiddenFromTopLevelHelp).
 *
 * `index.ts` parses argv and may exit on import, so it cannot be imported here. Its
 * registration block is rebuilt instead: every `program.addCommand(<ident>[, { hidden: true }])`
 * line is read from the source, the command object is imported from the module `index.ts`
 * imports it from, and it is added to a fresh program with the same options.
 */
async function realProgram(): Promise<{ program: Command; registered: Command[] }> {
  const source = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
  const importOf = new Map<string, string>();
  for (const [, names, from] of source.matchAll(/^import \{([^}]+)\} from '(\.[^']+)';$/gm)) {
    for (const name of names.split(',')) importOf.set(name.trim(), from);
  }
  const program = new Command('openlore');
  const registered: Command[] = [];
  for (const [, ident, hidden] of source.matchAll(/^program\.addCommand\((\w+)(, \{ hidden: true \})?\);$/gm)) {
    const from = importOf.get(ident);
    if (!from) throw new Error(`index.ts registers ${ident} but no import names it`);
    const mod = (await import(/* @vite-ignore */ from)) as Record<string, Command>;
    const command = mod[ident];
    program.addCommand(command, hidden ? { hidden: true } : undefined);
    registered.push(command);
  }
  // Every addCommand line must have been read, or the guard below checks a partial program.
  expect(registered.length).toBe(source.split('program.addCommand(').length - 1);
  applyJobGroupedHelp(program);
  return { program, registered };
}

/** The command names that have a row in the top-level help, by group heading. */
function helpRows(help: string): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  let heading = '';
  for (const line of help.split('\n')) {
    const head = /^(\S.*):$/.exec(line);
    if (head) heading = head[1];
    const row = /^ {2}([a-z][\w-]*)\b/.exec(line);
    if (row && heading && heading !== 'Options') rows.set(heading, [...(rows.get(heading) ?? []), row[1]]);
  }
  return rows;
}

describe('the real command surface', () => {
  let program: Command;
  let registered: Command[];
  let rows: Map<string, string[]>;

  beforeAll(async () => {
    ({ program, registered } = await realProgram());
    rows = helpRows(program.helpInformation());
  }, 120_000);

  it('places every registered command in a job group or the hidden list, never both', () => {
    const grouped = new Set(COMMAND_GROUPS.flatMap((g) => g.commands));
    const hidden = new Set(HIDDEN_PLUMBING_COMMANDS);
    const names = registered.map((c) => c.name());
    expect(names.filter((n) => !grouped.has(n) && !hidden.has(n)), 'commands with no job group').toEqual([]);
    expect(names.filter((n) => grouped.has(n) && hidden.has(n)), 'commands both grouped and hidden').toEqual([]);
    // Both lists name real commands only: a stale name would hide a typo.
    expect([...grouped, ...hidden].filter((n) => !names.includes(n)), 'names with no command').toEqual([]);
  });

  it('registers as hidden exactly the commands in HIDDEN_PLUMBING_COMMANDS', () => {
    const visible = new Set(program.createHelp().visibleCommands(program).map((c) => c.name()));
    const hiddenInProgram = registered.map((c) => c.name()).filter((n) => !visible.has(n));
    expect(hiddenInProgram.sort()).toEqual([...HIDDEN_PLUMBING_COMMANDS].sort());
  });

  it('lists no plumbing command in --help, and only `help` under Other', () => {
    const listed = [...rows.values()].flat();
    expect(listed.length).toBeGreaterThan(40);
    for (const name of HIDDEN_PLUMBING_COMMANDS) expect(listed).not.toContain(name);
    expect(rows.get('Other')).toEqual(['help']);
    expect(rows.get('Set up & run')).toContain('status');
    expect(rows.get('Govern a change')).toContain('handoff');
    expect(rows.get('Inspect & author specs')).toContain('mapping');
  });

  it('keeps every plumbing command registered and answering its own --help', () => {
    for (const name of HIDDEN_PLUMBING_COMMANDS) {
      const command = registered.find((c) => c.name() === name);
      expect(command, `${name} is registered`).toBeDefined();
      expect(command!.helpInformation()).toContain(`Usage: openlore ${name}`);
    }
  });

  it('shows a new ungrouped command under Other, which the Other-holds-only-help check rejects', () => {
    program.command('brand-new-cmd').description('not placed yet');
    applyJobGroupedHelp(program);
    expect(helpRows(program.helpInformation()).get('Other')).toEqual(['brand-new-cmd', 'help']);
  });
});
