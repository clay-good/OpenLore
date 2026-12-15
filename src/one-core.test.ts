/**
 * One core for every client (change: serve-every-client-from-one-core, tasks 2.1 and 2.2; spec
 * architecture `EveryClientUsesOneCore`).
 *
 * Two proofs:
 *
 *  1. Structural. The hook adapter (`cli/commands/hook.ts`) decides no action and builds no proof.
 *     Its source is parsed, and it fails when the file assigns an `action` or a `proof`, names an
 *     action value, or imports a check module. The same detector is run over a forged source, so a
 *     detector that finds nothing cannot pass.
 *
 *  2. Behavioral. One check, `verify_change`, is run through each surface that exposes it on the
 *     same repository state: the tool dispatch (the path of the MCP server, the serve daemon and
 *     Pi) and the `before-stop` hook (Claude Code, Codex). The verdict, finding codes, actions,
 *     proof and limits must be equal on a true break, a clean change and an incomplete check. The
 *     hook side is read from what the hook printed, not from the function both sides call.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { runHook } from './cli/commands/hook.js';
import { dispatchTool } from './core/services/tool-dispatch.js';
import { findingIdentity, readSession, writeSession } from './core/services/hook-session.js';
import { readStopNotices } from './core/services/stop-notices.js';
import { withLoggerOptions } from './utils/logger.js';

const SRC = dirname(fileURLToPath(import.meta.url));

// ── 1. Structural ───────────────────────────────────────────────────────────────────────────────

/** The values an action can take: the adapter must never write one. */
const ACTION_VALUES = new Set(['fix', 'decide', 'raise']);
/** The modules that compute findings. The adapter reaches them only through the shared core. */
const CHECK_MODULES = [
  'phantom-references', 'check-weakening', 'generated-file-guard', 'unexplained-uses', 'log-origin', 'file-briefing',
  'mcp-handlers/verify-change', 'mcp-handlers/impact-certificate', 'mcp-handlers/test-impact', 'peer-notices', 'session-ledger',
];

/** What in a source file decides an action, builds a proof, or loads a check: one line per breach. */
function adapterBreaches(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const at = (n: ts.Node) => `line ${file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1}`;
  const visit = (n: ts.Node): void => {
    // `{ action: … }`, `{ proof: … }`, `{ action }`, and `x.action = …`: a finding's action or proof being set.
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && (n.name.text === 'action' || n.name.text === 'proof')) {
      out.push(`${at(n)}: sets \`${n.name.text}\``);
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) && (n.left.name.text === 'action' || n.left.name.text === 'proof')) {
      out.push(`${at(n)}: assigns \`.${n.left.name.text}\``);
    }
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && ACTION_VALUES.has(n.text)) out.push(`${at(n)}: names the action value '${n.text}'`);
    // A static or dynamic import of a check module.
    const spec = ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) ? n.moduleSpecifier.text
      : ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0]) ? n.arguments[0].text
        : undefined;
    if (spec !== undefined) {
      const check = CHECK_MODULES.find(m => spec.endsWith(`/${m}.js`));
      if (check) out.push(`${at(n)}: imports the check module ${check}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

describe('the hook adapter decides no action and builds no proof (task 2.1)', () => {
  const hookSource = readFileSync(join(SRC, 'cli/commands/hook.ts'), 'utf-8');

  it('hook.ts sets no action, sets no proof, names no action value, and imports no check module', () => {
    expect(adapterBreaches('hook.ts', hookSource)).toEqual([]);
  });

  it('is not vacuous: each kind of breach is found in a forged adapter', () => {
    const forged = [
      "const a = { key: 'k', action: 'fix' as const };",
      'const b = { proof: { path: f.file } };',
      "item.action = RAISE.has(code) ? 'raise' : undefined;",
      "const { checkPhantomReferences } = await import('../../core/services/phantom-references.js');",
      "import { handleVerifyChange } from '../../core/services/mcp-handlers/verify-change.js';",
      'const c = { proof };',
    ].join('\n');
    const found = adapterBreaches('forged.ts', forged);
    expect(found).toEqual([
      'line 1: sets `action`', "line 1: names the action value 'fix'",
      'line 2: sets `proof`',
      'line 3: assigns `.action`', "line 3: names the action value 'raise'",
      'line 4: imports the check module phantom-references',
      'line 5: imports the check module mcp-handlers/verify-change',
      'line 6: sets `proof`',
    ]);
  });

  it('the adapter reads the shared core, and the parser sees the whole file', () => {
    expect(hookSource).toContain("from '../../core/services/loop-findings.js'");
    // The file is the real adapter (it holds the moment runner), not an empty or moved one.
    expect(hookSource).toContain('export async function runHook(');
    expect(hookSource.length).toBeGreaterThan(20_000);
  });

  it('the action table and the proof rules live in the shared core', () => {
    const core = readFileSync(join(SRC, 'core/services/loop-findings.ts'), 'utf-8');
    for (const name of ['VERIFY_CHANGE_ACTION', 'RAISE_CODES', 'function exportAction', 'export async function stateReceiptItems', 'export async function pendingEditFindings']) {
      expect(core, name).toContain(name);
      expect(hookSource, name).not.toContain(name);
    }
  });
});

// ── 2. Behavioral ───────────────────────────────────────────────────────────────────────────────

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };

const BASE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'one-core', private: true, type: 'module' }),
  'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n',
  'src/app.ts': "import { add } from './math.js';\n\nexport function total(): number {\n  return add(1, 2);\n}\n",
};

/** The three repository states the spec names. */
const STATES: Record<'break' | 'clean' | 'incomplete', Record<string, string>> = {
  // A required parameter added with a stale caller, and an import of a module that does not exist.
  break: {
    'src/math.ts': 'export function add(a: number, b: number, c: number): number {\n  return a + b + c;\n}\n\nexport function half(n: number): number {\n  return n / 2;\n}\n',
    'src/app.ts': "import { add } from './math.js';\nimport { missing } from './nowhere.js';\n\nexport function total(): number {\n  return add(1, 2) + missing();\n}\n",
  },
  clean: { 'src/math.ts': `// adds two numbers\n${BASE['src/math.ts']}` },
  // An import through a path alias: the reference and cycle checks cannot resolve it, and say so.
  incomplete: {
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@lib/*': ['src/*'] } } }),
    'src/app.ts': "import { add } from './math.js';\nimport { half } from '@lib/math.js';\n\nexport function total(): number {\n  return add(1, 2) + half(2);\n}\n",
  },
};

interface Stated { code?: string; subject?: string; action?: string; proof: { path?: string; lineText?: string; discriminator?: string }; id: string }
interface ToolAnswer { items: Array<{ check: string; severity: string; stated?: Stated }>; checksIncomplete: string[]; summary: { actionItems: number } }
/** One printed hook line: the finding id, its action, and its proof as printed. */
interface HookLine { id: string; action?: string; proofPath?: string; proofLine?: string; handedBack: boolean }
interface Surfaces { tool: ToolAnswer; hook: { blocked: boolean; lines: HookLine[]; incomplete: string[] } }

let root = '';
const write = (rel: string, content: string): void => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), content); };
const seen = new Map<string, Surfaces>();

/** The finding lines of one receipt text. */
function hookLines(text: string | undefined, handedBack: boolean): HookLine[] {
  const out: HookLine[] = [];
  for (const line of (text ?? '').split('\n')) {
    const id = /\[f:([0-9a-f]+)\]$/.exec(line)?.[1];
    if (!id) continue;
    const proof = /; proof: ([^:)]+)(?:: (.*))?\) \[f:/.exec(line);
    out.push({ id, action: /; action: (\w+)[;)]/.exec(line)?.[1], proofPath: proof?.[1], proofLine: proof?.[2], handedBack });
  }
  return out;
}

async function runBoth(name: keyof typeof STATES): Promise<Surfaces> {
  const edit = STATES[name];
  for (const [rel, c] of Object.entries(edit)) write(rel, c);
  try {
    const tool = await dispatchTool('verify_change', { directory: root }, root) as ToolAnswer;
    // The session's own change: an empty dirty record, taken before the edit.
    const session = `one-core-${name}`;
    const rec = readSession(root, session);
    rec.dirtyAtStart = {};
    rec.startedAt = new Date().toISOString();
    await writeSession(root, session, rec);
    const out = (await runHook('before-stop', JSON.stringify({ session_id: session, cwd: root, stop_hook_active: false }))).stdout;
    const o = out ? JSON.parse(out) as { decision?: string; reason?: string; systemMessage?: string } : {};
    const notice = readStopNotices(root)?.notices.find(n => n.subject.startsWith('incomplete:'));
    return {
      tool,
      hook: {
        blocked: o.decision === 'block',
        lines: [...hookLines(o.reason, true), ...hookLines(o.systemMessage, false)],
        incomplete: notice ? notice.subject.slice('incomplete:'.length).split(',') : [],
      },
    };
  } finally {
    for (const rel of Object.keys(edit)) {
      if (BASE[rel] === undefined) rmSync(join(root, rel), { force: true });
      else write(rel, BASE[rel]);
    }
  }
}

describe('one check gives one answer on every surface (task 2.2)', () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'olonecore-')));
    for (const [rel, c] of Object.entries(BASE)) write(rel, c);
    const { openloreInit } = await import('./api/init.js');
    const { openloreAnalyze } = await import('./api/analyze.js');
    await withLoggerOptions({ quiet: true }, () => openloreInit({ rootPath: root }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: GIT_ENV });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'base');
    await withLoggerOptions({ quiet: true }, () => openloreAnalyze({ rootPath: root }));
    for (const name of ['break', 'clean', 'incomplete'] as const) seen.set(name, await runBoth(name));
  }, 600_000);

  afterAll(() => {
    if (root) try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left for the OS to reap */ }
  });

  it('a true break: the same findings, with the same code, action and proof', () => {
    const { tool, hook } = seen.get('break')!;
    const stated = tool.items.map(i => i.stated!);
    // The premise: the tool answer holds the two breaks, each stated, and the trade-off line.
    expect(stated.every(Boolean), 'every tool item carries what is stated for it').toBe(true);
    expect(stated.map(s => `${s.code}:${s.action}`).sort()).toEqual(['blast_radius:decide', 'param-required-added:fix', 'unresolved-internal-import:fix']);

    // Equal sets: every finding the tool states is on the hook's lines, and the hook adds none.
    expect(hook.lines.map(l => l.id).sort()).toEqual(stated.map(s => s.id).sort());
    for (const s of stated) {
      const line = hook.lines.find(l => l.id === s.id)!;
      // The id is the hash of code, subject and proof, so an equal id is an equal code and proof;
      // it is recomputed here from the tool's own fields rather than trusted.
      expect(findingIdentity(s.code!, s.subject!, s.proof).id, s.code).toBe(line.id);
      expect(line.action, s.code).toBe(s.action);
      expect(line.proofPath, s.code).toBe(s.proof.path);
      if (s.proof.lineText !== undefined) expect(line.proofLine, s.code).toBe(s.proof.lineText.trim());
    }
    // The proof of the invented import is the line the diff added.
    expect(stated.find(s => s.code === 'unresolved-internal-import')!.proof).toEqual({ path: 'src/app.ts', lineText: "import { missing } from './nowhere.js';" });
    // The verdict: the tool reports action items, and the hook holds the stop for the two breaks.
    expect(tool.summary.actionItems).toBe(3);
    expect(hook.blocked).toBe(true);
    expect(hook.lines.filter(l => l.handedBack).map(l => l.action)).toEqual(['fix', 'fix']);
    expect(hook.lines.filter(l => !l.handedBack).map(l => l.action)).toEqual(['decide']);
    expect(tool.checksIncomplete).toEqual(hook.incomplete);
  });

  it('a clean change: no finding and no limit on either surface', () => {
    const { tool, hook } = seen.get('clean')!;
    expect(tool.items).toEqual([]);
    expect(tool.summary.actionItems).toBe(0);
    expect(hook.lines).toEqual([]);
    expect(hook.blocked).toBe(false);
    expect(tool.checksIncomplete).toEqual([]);
    expect(hook.incomplete).toEqual([]);
  });

  it('an incomplete check: the same checks are named as not fully assessed, and neither surface reads it as clean', () => {
    const { tool, hook } = seen.get('incomplete')!;
    expect(tool.checksIncomplete.length).toBeGreaterThan(0);
    expect([...tool.checksIncomplete].sort()).toEqual([...hook.incomplete].sort());
    expect(tool.checksIncomplete).toContain('phantom_references');
    // No finding is invented for what was not assessed.
    expect(tool.items.filter(i => i.stated?.action)).toEqual([]);
    expect(hook.lines).toEqual([]);
    expect(hook.blocked).toBe(false);
  });
});
