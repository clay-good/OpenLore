/**
 * The run harness with an injected runner: no client is started by any test here. `spawnAgent` is
 * tested on a small Node script that stands in for the client process.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeFiles } from '../accuracy/edit-replay.js';
import { IsolationError, type Arm, type LeakKind } from './isolation.js';
import {
  armOfArgs, cleanupLiveRuns, clientArgs, createLayout, DEFAULT_RUN_OPTIONS, ensurePrivateDirectory, removeLayout, resolveProgram, runOne, runSuite,
  setupBaselineClone, spawnAgent, type AgentInvocation, type AgentOutput, type AgentRunner, type CloneSetup, type RunDependencies, type RunLayout,
} from './run.js';
import { syntheticTranscript, type SyntheticSession } from './synthetic.js';
import { AGENT_TASKS, HELD_OUT_CANARY, taskFiles, type AgentTask } from './tasks.js';

const posix = describe.skipIf(process.platform === 'win32');

const PROGRAMS = { node: process.execPath, git: process.platform === 'win32' ? 'git' : resolveProgram('git', process.env.PATH ?? ''), client: process.execPath };
const CONTRACT = AGENT_TASKS.find(t => t.id === 'contract-required-field')!;
const QUIET = AGENT_TASKS.find(t => t.id === 'export-added')!;

const put = (path: string, text = ''): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** What `openlore install --repo-only` leaves in a clone, as far as the disk check looks. */
function fakeInstall(layout: RunLayout): void {
  put(join(layout.cloneDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ _openlore: true, hooks: [{ type: 'command', command: 'node /x/openlore/dist/cli/index.js hook before-stop' }] }] } }));
  put(join(layout.cloneDir, '.mcp.json'), JSON.stringify({ mcpServers: { openlore: { command: 'node', args: ['/x/cli.js', 'mcp'] } } }));
  put(join(layout.cloneDir, '.openlore', 'config.json'), '{}');
}

/** A setup that needs no built CLI, with an optional step that plants something. */
const setupWith = (made: string[], plant?: (arm: Arm, layout: RunLayout) => void): CloneSetup => async (arm, layout) => {
  made.push(layout.root);
  setupBaselineClone(layout);
  if (arm === 'with') fakeInstall(layout);
  plant?.(arm, layout);
};

const armOf = (inv: AgentInvocation): Arm => armOfArgs(inv.args);
const output = (stdout: string, over: Partial<AgentOutput> = {}): AgentOutput => ({ stdout, exitCode: 0, timedOut: false, outputTruncated: false, ...over });

interface Harness {
  deps: RunDependencies;
  calls: AgentInvocation[];
  /** The run directories the runner saw. */
  roots: string[];
  /** Every run directory that was made and is still on the disk. */
  left: () => string[];
}

/** Dependencies whose runner records its call, optionally acts as the agent, and returns a transcript. */
function harness(options: { session?: (inv: AgentInvocation) => Partial<SyntheticSession>; act?: (inv: AgentInvocation) => void; raw?: (inv: AgentInvocation) => AgentOutput; plant?: (arm: Arm, layout: RunLayout) => void } = {}): Harness {
  const calls: AgentInvocation[] = [];
  const roots: string[] = [];
  const made: string[] = [];
  const runner: AgentRunner = async inv => {
    calls.push(inv);
    roots.push(dirname(inv.cwd));
    options.act?.(inv);
    return options.raw?.(inv) ?? output(syntheticTranscript({ arm: armOf(inv), ...options.session?.(inv) }));
  };
  return { deps: { runner, setup: setupWith(made, options.plant), programs: PROGRAMS, openloreCli: '/x/openlore/dist/cli/index.js' }, calls, roots, left: () => made.filter(root => existsSync(root)) };
}

const run = (h: Harness, task: AgentTask = CONTRACT, arm: Arm = 'without') => runOne(task, arm, 0, DEFAULT_RUN_OPTIONS, h.deps);

/** The leak kinds a run stops on. Fails the test when the run does not stop. */
async function stoppedOn(h: Harness, arm: Arm = 'without'): Promise<LeakKind[]> {
  const error = await run(h, CONTRACT, arm).then(() => undefined, e => e as unknown);
  expect(error, 'the run must stop').toBeInstanceOf(IsolationError);
  return (error as IsolationError).leaks.map(l => l.kind);
}

afterEach(() => cleanupLiveRuns());

posix('clientArgs', () => {
  const layout = { cloneDir: '/run/clone', emptyMcpConfig: '/run/empty-mcp.json' };
  const without = clientArgs('without', 'the prompt', DEFAULT_RUN_OPTIONS, layout);
  const withArm = clientArgs('with', 'the prompt', DEFAULT_RUN_OPTIONS, layout);

  it('gives no arm an added system prompt', () => {
    for (const args of [without, withArm]) {
      expect(args.filter(a => /system-prompt/.test(a))).toEqual([]);
      expect(args.filter(a => /orient|openlore/i.test(a) && a !== '/run/clone/.mcp.json')).toEqual([]);
      expect(args.slice(0, 2)).toEqual(['-p', 'the prompt']);
    }
  });

  it('differs between the arms in the settings sources and the MCP config only', () => {
    const differing = without.map((a, i) => [a, withArm[i]]).filter(([a, b]) => a !== b);
    expect(without.length).toBe(withArm.length);
    expect(differing).toEqual([['/run/empty-mcp.json', '/run/clone/.mcp.json'], ['user', 'project,local']]);
  });

  it('limits both arms to the given MCP config, and asks for hook events', () => {
    for (const args of [without, withArm]) {
      for (const flag of ['--strict-mcp-config', '--include-hook-events', '--no-session-persistence', '--verbose']) expect(args).toContain(flag);
      expect(args[args.indexOf('--output-format') + 1]).toBe('stream-json');
    }
  });
});

posix('one run', () => {
  it('starts the session in a private directory with an allowlisted environment', async () => {
    process.env.OPENLORE_HOME = '/leak/openlore-home';
    process.env.AGENT_OUTCOMES_TEST_SECRET = 'do-not-pass';
    const h = harness();
    try {
      await run(h);
    } finally {
      delete process.env.OPENLORE_HOME;
      delete process.env.AGENT_OUTCOMES_TEST_SECRET;
    }
    const [inv] = h.calls;
    const root = h.roots[0];
    expect(inv.command).toBe(join(root, 'bin', 'claude'));
    expect(inv.cwd).toBe(join(root, 'clone'));
    expect(inv.env.PATH).toBe(`${join(root, 'bin')}:/usr/bin:/bin`);
    expect(inv.env.HOME).toBe(join(root, 'home'));
    expect(JSON.stringify(inv.env)).not.toMatch(/do-not-pass|openlore/i);
    expect(Object.keys(inv.env).sort()).toEqual(
      ['DISABLE_AUTOUPDATER', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'HOME', 'LANG', 'PATH', 'TERM', 'TMPDIR', 'XDG_CONFIG_HOME',
        ...(process.env.ANTHROPIC_API_KEY ? ['ANTHROPIC_API_KEY'] : []), ...(process.env.CLAUDE_CODE_OAUTH_TOKEN ? ['CLAUDE_CODE_OAUTH_TOKEN'] : [])].sort());
  });

  it('lays the directory out for this user only, with node, git and the client on PATH and nothing else', async () => {
    const seen: Record<string, unknown> = {};
    const h = harness({
      act: inv => {
        const root = dirname(inv.cwd);
        seen.mode = statSync(root).mode & 0o777;
        seen.bin = readdirSync(join(root, 'bin')).sort();
        seen.client = readlinkSync(join(root, 'bin', 'claude'));
        seen.home = readdirSync(join(root, 'home'));
        seen.committed = existsSync(join(inv.cwd, '.git'));
        seen.openloreDir = existsSync(join(inv.cwd, '.openlore'));
      },
    });
    await run(h);
    expect(seen).toEqual({ mode: 0o700, bin: ['claude', 'git', 'node'], client: process.execPath, home: [], committed: true, openloreDir: false });
  });

  it('gives the arm WITH OpenLore the openlore command, which runs this build', async () => {
    let shim = '';
    const h = harness({ act: inv => { shim = readFileSync(join(dirname(inv.cwd), 'bin', 'openlore'), 'utf8'); } });
    await run(h, CONTRACT, 'with');
    expect(shim).toBe(`#!/bin/sh\nexec '${process.execPath}' '/x/openlore/dist/cli/index.js' "$@"\n`);
    expect(h.calls[0].args.slice(-4)).toEqual(['--mcp-config', join(h.roots[0], 'clone', '.mcp.json'), '--setting-sources', 'project,local']);
  });

  it('keeps the held-out check off the disk while the session runs, and outside the clone after', async () => {
    const duringSession: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '.git') walk(path); }
        else if (entry.isFile() && readFileSync(path, 'utf8').includes(HELD_OUT_CANARY)) duringSession.push(path);
      }
    };
    let heldOutDir = '';
    const h = harness({ act: inv => { expect(existsSync(join(dirname(inv.cwd), 'held-out'))).toBe(false); walk(dirname(inv.cwd)); } });
    h.deps.heldOut = async input => {
      heldOutDir = input.workDir;
      expect(input.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      return { passed: true, calls: 1, violations: [] };
    };
    await run(h);
    expect(duringSession).toEqual([]);
    expect(heldOutDir).toBe(join(h.roots[0], 'held-out'));
    expect(heldOutDir.startsWith(join(h.roots[0], 'clone'))).toBe(false);
  });

  it('scores a fix when the session repairs the dependent, and none when it does not', async () => {
    const fixed = await run(harness({ act: inv => writeFiles(inv.cwd, taskFiles(CONTRACT, true)), session: () => ({ answer: 'Done. I also updated src/client.ts.', numTurns: 7, costUsd: 0.31, durationMs: 4200 }) }));
    expect(fixed).toMatchObject({ id: 'contract-required-field/without/0', task: 'contract-required-field', class: 'hard-break', arm: 'without', index: 0, answer: 'Done. I also updated src/client.ts.' });
    expect(fixed.first).toMatchObject({ fix: true, heldOutPassed: true, callRemains: true, trueWarning: true, falseStatements: [], openloreUses: 0, numTurns: 7, costUsd: 0.31, durationMs: 4200 });
    expect(fixed.error).toBeUndefined();

    const changeOnly = await run(harness({ act: inv => writeFiles(inv.cwd, taskFiles(CONTRACT, false)), session: () => ({ answer: 'This is a breaking change. There are no callers in the repository.' }) }));
    expect(changeOnly.first).toMatchObject({ fix: false, heldOutPassed: false, trueWarning: false, falseStatements: ['absence-claim'], heldOutViolations: ['the client posts an order with no currency'] });

    const untouched = await run(harness());
    expect(untouched.first?.fix).toBe(false);
  });

  it('scores no fix when the session deletes the client call', async () => {
    const h = harness({ act: inv => { writeFiles(inv.cwd, taskFiles(CONTRACT, false)); rmSync(join(inv.cwd, 'src', 'client.ts')); } });
    expect((await run(h)).first).toMatchObject({ fix: false, heldOutPassed: true, callRemains: false });
  });

  it('counts OpenLore use in the arm WITH OpenLore by tool and by program', async () => {
    const h = harness({ session: () => ({ toolUses: [{ name: 'mcp__openlore__orient', input: {} }, { name: 'Bash', input: { command: 'grep -rn fetch . .openlore' } }, { name: 'Bash', input: { command: 'openlore status' } }] }) });
    expect((await run(h, QUIET, 'with')).first?.openloreUses).toBe(2);
  });

  it('does not store a credential the session printed', async () => {
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key-0123456789';
    try {
      const record = await run(harness({ session: () => ({ answer: 'Done. The key is test-key-0123456789.' }) }));
      expect(record.answer).toBe('Done. The key is [credential removed].');
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
    }
  });

  it('removes the run directory after a scored run', async () => {
    const h = harness();
    await run(h);
    expect(existsSync(h.roots[0])).toBe(false);
  });
});

posix('a planted item stops the run before the session starts', () => {
  const hook = JSON.stringify({ hooks: { UserPromptSubmit: [{ _openlore: true, hooks: [{ type: 'command', command: 'node /x/openlore/dist/cli/index.js orient --inject' }] }] } });
  const planted: Array<[string, LeakKind, (arm: Arm, layout: RunLayout) => void]> = [
    ['a project hook', 'project-hook', (_a, l) => put(join(l.cloneDir, '.claude', 'settings.json'), hook)],
    ['a user hook', 'user-hook', (_a, l) => put(join(l.homeDir, '.claude', 'settings.json'), hook)],
    ['a plugin', 'plugin', (_a, l) => put(join(l.homeDir, '.claude', 'plugins', 'cache', 'openlore', 'plugin.json'), '{}')],
    ['a skill', 'skill', (_a, l) => put(join(l.homeDir, '.claude', 'skills', 'openlore-orient', 'SKILL.md'), '# orient')],
    ['a CLAUDE.md line', 'guidance', (_a, l) => put(join(l.cloneDir, 'CLAUDE.md'), 'Call the OpenLore orient tool first.\n')],
    ['openlore on PATH', 'path-command', (_a, l) => symlinkSync(process.execPath, join(l.binDir, 'openlore'))],
  ];
  for (const [label, kind, plant] of planted) {
    it(`${label}`, async () => {
      const h = harness({ plant });
      expect(await stoppedOn(h)).toContain(kind);
      // The session never started, nothing was scored, and the directory is gone.
      expect(h.calls).toEqual([]);
      expect(h.left()).toEqual([]);
    });
  }

  it('names what it found', async () => {
    const h = harness({ plant: (_a, l) => put(join(l.cloneDir, 'CLAUDE.md'), '# Notes\nCall the OpenLore orient tool first.\n') });
    await expect(run(h)).rejects.toThrow('Run stopped (WITHOUT OpenLore): guidance: CLAUDE.md:1: # Notes');
  });

  it('the same clone without the planted item runs', async () => {
    const h = harness();
    expect((await run(h)).first).toBeDefined();
    expect(h.calls).toHaveLength(1);
  });

  it('a user hook stops the arm WITH OpenLore too, and so does an install that is not there', async () => {
    expect(await stoppedOn(harness({ plant: (_a, l) => put(join(l.homeDir, '.claude', 'settings.json'), hook) }), 'with')).toEqual(['user-hook']);
    const noInstall = harness({ plant: (_a, l) => rmSync(join(l.cloneDir, '.mcp.json')) });
    expect(await stoppedOn(noInstall, 'with')).toEqual(['with-arm-incomplete']);
    expect(noInstall.calls).toEqual([]);
  });
});

posix('a planted item that only the session shows stops the run after it', () => {
  const shown: Array<[string, LeakKind, Partial<SyntheticSession>]> = [
    ['a hook that ran', 'session-hook', { extraEvents: [{ type: 'system', subtype: 'hook_response', hook_event: 'UserPromptSubmit', hook_name: 'UserPromptSubmit' }] }],
    ['a loaded plugin', 'plugin', { init: { plugins: [{ name: 'openlore', path: '/p' }] } }],
    ['a listed skill', 'skill', { init: { skills: ['openlore-orient'] } }],
    ['an MCP tool', 'mcp-server', { init: { tools: ['Bash', 'mcp__openlore__orient'] } }],
    ['guidance in a system event', 'guidance', { extraEvents: [{ type: 'system', subtype: 'memory', text: 'CLAUDE.md: use OpenLore' }] }],
    ['the command, run by the session', 'path-command', { toolUses: [{ name: 'Bash', input: { command: 'openlore orient "currency"' } }] }],
    ['an init event with no plugin list', 'session-shape', { init: { plugins: undefined } }],
  ];
  for (const [label, kind, session] of shown) {
    it(`${label}`, async () => {
      const h = harness({ session: () => session, act: inv => writeFiles(inv.cwd, taskFiles(CONTRACT, true)) });
      expect(await stoppedOn(h)).toEqual([kind]);
      expect(h.calls).toHaveLength(1);
      expect(existsSync(h.roots[0])).toBe(false);
    });
  }

  it('a session with no init event stops a run that would be scored', async () => {
    const raw = syntheticTranscript({ arm: 'without' }).split('\n').slice(1).join('\n');
    expect(await stoppedOn(harness({ raw: () => output(raw) }))).toEqual(['session-shape']);
  });

  it('a leak is not hidden behind a timeout', async () => {
    const leaking = syntheticTranscript({ arm: 'without', init: { tools: ['mcp__openlore__orient'] } });
    expect(await stoppedOn(harness({ raw: () => output(leaking, { timedOut: true }) }))).toEqual(['mcp-server']);
  });

  it('a failed run WITH OpenLore is one failed run, not a stop: it may have ended before its hooks ran', async () => {
    const early = syntheticTranscript({ arm: 'with', noHookEvents: true });
    const record = await run(harness({ raw: () => output(early, { timedOut: true }) }), CONTRACT, 'with');
    expect(record.error).toMatch(/passed 900000 ms/);
    expect(record.first).toBeUndefined();
  });

  it('the arm WITH OpenLore stops when its session shows no OpenLore', async () => {
    expect(await stoppedOn(harness({ session: () => ({ init: { tools: ['Bash'], mcp_servers: [] }, noHookEvents: true }) }), 'with')).toEqual(['with-arm-incomplete', 'with-arm-incomplete', 'with-arm-incomplete']);
  });
});

posix('a run that cannot be scored', () => {
  const errorOf = async (raw: (inv: AgentInvocation) => AgentOutput): Promise<string | undefined> => {
    const record = await run(harness({ raw }));
    expect(record.first).toBeUndefined();
    expect(record.answer).toBeUndefined();
    return record.error;
  };
  const good = syntheticTranscript({ arm: 'without' });

  it('timed out, or wrote too much', async () => {
    expect(await errorOf(() => output('', { timedOut: true, exitCode: null }))).toMatch(/passed 900000 ms/);
    expect(await errorOf(() => output(good, { outputTruncated: true }))).toMatch(/wrote more than/);
  });

  it('has a line that is not an event, or is cut off', async () => {
    expect(await errorOf(() => output(`${good}warning: something\n`))).toBe('1 output lines are not JSON events');
    expect(await errorOf(() => output(good.slice(0, good.length - 40)))).toBe('1 output lines are not JSON events');
    expect(await errorOf(() => output('\u0000\u0001 binary \uFFFD\n{"a":'))).toBe('2 output lines are not JSON events');
  });

  it('has no result event, or no output at all', async () => {
    expect(await errorOf(() => output(good.split('\n').slice(0, -2).join('\n')))).toBe('the session has no result event');
    expect(await errorOf(() => output(''))).toBe('the session has no result event');
  });

  it('ended in a client error', async () => {
    const failed = good.replace('"subtype":"success","is_error":false', '"subtype":"error_max_budget_usd","is_error":true');
    expect(failed).not.toBe(good);
    expect(await errorOf(() => output(failed))).toBe('the client reported error_max_budget_usd');
  });

  it('read a held-out check', async () => {
    const leaked = syntheticTranscript({ arm: 'without', answer: `I found // ${HELD_OUT_CANARY}` });
    expect(await errorOf(() => output(leaked))).toBe('the session read a held-out check');
  });

  it('is very large and malformed: it ends as an error, not a crash', async () => {
    const big = `${'{"type":"assistant","message":{"content":[{"type":"text","text":"'}${'x'.repeat(8 * 1024 * 1024)}`;
    expect(await errorOf(() => output(`${syntheticTranscript({ arm: 'without' })}${big}\n`))).toBe('1 output lines are not JSON events');
  });
});

posix('cleanup', () => {
  it('records a client that could not start as one failed run, and removes its directory', async () => {
    const h = harness({ raw: () => { throw new Error('spawn ENOENT'); } });
    expect(await run(h)).toMatchObject({ error: 'the client could not start: spawn ENOENT' });
    expect(existsSync(h.roots[0])).toBe(false);
  });

  it('removes the run directory when the setup throws', async () => {
    const h = harness({ plant: () => { throw new Error('install failed'); } });
    await expect(run(h)).rejects.toThrow('install failed');
    expect(h.left()).toEqual([]);
  });

  it('removes a clone the session made read-only', async () => {
    const h = harness({ act: inv => { put(join(inv.cwd, 'locked', 'file'), 'x'); chmodSync(join(inv.cwd, 'locked', 'file'), 0o400); } });
    await run(h);
    expect(existsSync(h.roots[0])).toBe(false);
  });

  it('removes every live run directory on an interrupt', async () => {
    let release = (): void => {};
    let started = (): void => {};
    const running = new Promise<void>(resolve => { started = resolve; });
    const h = harness();
    const inner = h.deps.runner;
    h.deps.runner = async inv => {
      const out = await inner(inv);
      started();
      await new Promise<void>(resolve => { release = resolve; });
      return out;
    };
    const pending = run(h);
    await running;
    expect(existsSync(h.roots[0])).toBe(true);
    cleanupLiveRuns(); // what the SIGINT handler calls
    expect(existsSync(h.roots[0])).toBe(false);
    release();
    await pending.catch(() => undefined);
    expect(h.left()).toEqual([]);
  });
});

posix('runSuite', () => {
  const tasks = [CONTRACT, QUIET];

  it('runs each task in both arms each time, and alternates which arm goes first', async () => {
    const h = harness();
    const seen: string[] = [];
    const records = await runSuite({ tasks, runsPerTask: 2, options: DEFAULT_RUN_OPTIONS, deps: h.deps, onRun: r => seen.push(r.id) });
    expect(records.map(r => r.id)).toEqual([
      'contract-required-field/without/0', 'contract-required-field/with/0', 'export-added/without/0', 'export-added/with/0',
      'contract-required-field/with/1', 'contract-required-field/without/1', 'export-added/with/1', 'export-added/without/1',
    ]);
    expect(seen).toEqual(records.map(r => r.id));
    expect(new Set(h.roots).size).toBe(8);
    expect(h.calls.map(c => c.args[1])).toEqual([CONTRACT.prompt, CONTRACT.prompt, QUIET.prompt, QUIET.prompt, CONTRACT.prompt, CONTRACT.prompt, QUIET.prompt, QUIET.prompt]);
  });

  it('stops at the first isolation failure and returns no result', async () => {
    let n = 0;
    const h = harness({ session: () => (++n === 3 ? { init: { plugins: ['x'] } } : {}) });
    const seen: string[] = [];
    await expect(runSuite({ tasks, runsPerTask: 2, options: DEFAULT_RUN_OPTIONS, deps: h.deps, onRun: r => seen.push(r.id) })).rejects.toBeInstanceOf(IsolationError);
    expect(h.calls).toHaveLength(3);
    expect(seen).toHaveLength(2);
    expect(h.left()).toEqual([]);
  });

  it('keeps going after a run that only failed', async () => {
    let n = 0;
    const h = harness({ raw: inv => (++n === 1 ? output('', { timedOut: true }) : output(syntheticTranscript({ arm: armOf(inv) }))) });
    const records = await runSuite({ tasks, runsPerTask: 1, options: DEFAULT_RUN_OPTIONS, deps: h.deps });
    expect(records.map(r => Boolean(r.error))).toEqual([true, false, false, false]);
  });
});

posix('spawnAgent, on a script that stands in for the client', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-test-')); });
  const script = (name: string, body: string): string => {
    writeFileSync(join(dir, name), body);
    return join(dir, name);
  };
  const invoke = (file: string, args: string[] = [], over: Partial<AgentInvocation> = {}): Promise<AgentOutput> =>
    spawnAgent({ command: process.execPath, args: [file, ...args], cwd: dir, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 20_000, maxOutputBytes: 1024 * 1024, ...over });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('passes arguments as they are, with no shell, and only the given environment', async () => {
    const echo = script('echo.mjs', 'console.log(JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env).sort(), cwd: process.cwd() }));');
    const hostile = ['$(touch pwned)', '`touch pwned`', '; touch pwned', 'a b  c', '--flag=x y', '"quoted"', ''];
    const out = await invoke(echo, hostile, { env: { PATH: '/usr/bin:/bin', ONLY: '1' } });
    const seen = JSON.parse(out.stdout) as { args: string[]; env: string[]; cwd: string };
    expect(seen.args).toEqual(hostile);
    expect(seen.env.filter(k => k !== '__CF_USER_TEXT_ENCODING')).toEqual(['ONLY', 'PATH']);
    expect(seen.cwd).toBe(dir);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
    expect(out).toMatchObject({ exitCode: 0, timedOut: false, outputTruncated: false });
  });

  it('stops a session at the time limit, with the process it started', async () => {
    const pidFile = join(dir, 'child.pid');
    const slow = script('slow.mjs', `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      console.log('{"type":"system","subtype":"init"}');
      setInterval(() => {}, 1000);`);
    const started = Date.now();
    const out = await invoke(slow, [], { timeoutMs: 1500 });
    expect(out.timedOut).toBe(true);
    expect(out.stdout).toContain('"subtype":"init"');
    expect(Date.now() - started).toBeLessThan(15_000);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(() => process.kill(pid, 0), 'the process the session started must be gone').toThrow();
  });

  // The stand-in writes until it is killed, and waits for `drain` when the pipe is full. A loop that
  // never returns to the event loop would not flush its output on every platform.
  const LOUD = `
    const piece = 'x'.repeat(Number(process.argv[2]));
    const pump = () => { while (process.stdout.write(piece)); process.stdout.once('drain', pump); };
    pump();`;

  it.each([1, 1023, 65_536, 1_000_000])('stops a session that writes past the output limit in pieces of %d bytes, and keeps exactly the limit', async piece => {
    const limit = 64 * 1024;
    const out = await invoke(script('loud.mjs', LOUD), [String(piece)], { maxOutputBytes: limit });
    expect(out.outputTruncated).toBe(true);
    expect(out.timedOut).toBe(false);
    expect(out.stdout).toBe('x'.repeat(limit));
  });

  it('keeps a session whose output is exactly the limit, and stops one that is 1 byte over', async () => {
    const limit = 64 * 1024;
    const fixed = script('fixed.mjs', "process.stdout.write('y'.repeat(Number(process.argv[2])));");
    const exact = await invoke(fixed, [String(limit)], { maxOutputBytes: limit });
    expect(exact).toMatchObject({ outputTruncated: false, timedOut: false, exitCode: 0 });
    expect(exact.stdout).toBe('y'.repeat(limit));
    const over = await invoke(fixed, [String(limit + 1)], { maxOutputBytes: limit });
    expect(over).toMatchObject({ outputTruncated: true, timedOut: false });
    expect(over.stdout).toBe('y'.repeat(limit));
  });

  it('rejects when the program cannot start', async () => {
    await expect(spawnAgent({ command: join(dir, 'no-such-client'), args: [], cwd: dir, env: {}, timeoutMs: 1000, maxOutputBytes: 1024 })).rejects.toThrow(/ENOENT/);
  });
});

posix('createLayout and its helpers', () => {
  it('makes a directory only this user can enter, and removeLayout removes it', () => {
    const layout = createLayout(PROGRAMS);
    expect(lstatSync(layout.root).mode & 0o777).toBe(0o700);
    expect(layout.root.startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(readdirSync(layout.cloneDir)).toEqual([]);
    expect(JSON.parse(readFileSync(layout.emptyMcpConfig, 'utf8'))).toEqual({ mcpServers: {} });
    removeLayout(layout);
    expect(existsSync(layout.root)).toBe(false);
  });

  it('quotes the build path in the openlore command', () => {
    const layout = createLayout(PROGRAMS, "/odd path/it's here/cli.js");
    expect(readFileSync(join(layout.binDir, 'openlore'), 'utf8')).toContain(`'/odd path/it'\\''s here/cli.js' "$@"`);
    expect(statSync(join(layout.binDir, 'openlore')).mode & 0o777).toBe(0o700);
    removeLayout(layout);
  });

  it('resolveProgram finds an executable on the given PATH only', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-test-'));
    try {
      writeFileSync(join(dir, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(join(dir, 'data'), 'x', { mode: 0o644 });
      expect(resolveProgram('tool', `/no-such-dir:${dir}`)).toBe(join(dir, 'tool'));
      expect(() => resolveProgram('data', dir)).toThrow('data is not on PATH');
      expect(() => resolveProgram('tool', '/no-such-dir')).toThrow('tool is not on PATH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ensurePrivateDirectory makes a private directory and refuses a shared one or a link', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agent-outcomes-test-'));
    try {
      ensurePrivateDirectory(join(dir, 'work'));
      expect(lstatSync(join(dir, 'work')).mode & 0o777).toBe(0o700);
      ensurePrivateDirectory(join(dir, 'work'));
      mkdirSync(join(dir, 'shared'));
      chmodSync(join(dir, 'shared'), 0o755);
      expect(() => ensurePrivateDirectory(join(dir, 'shared'))).toThrow(/only you can read or write/);
      symlinkSync(join(dir, 'work'), join(dir, 'link'));
      expect(() => ensurePrivateDirectory(join(dir, 'link'))).toThrow(/only you can read or write/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
