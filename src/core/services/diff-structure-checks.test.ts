import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { addedLineText, addedSecrets, introducedCycles, parseAddedLines, unquoteGitPath, type DiffFile, type ImportEdgeDelta } from './diff-structure-checks.js';
import { detectSelfIdentifyingSecrets } from './secret-redaction.js';

/** A delta from a working-tree adjacency list and the edges the diff added. */
function delta(head: Record<string, Array<string | [string, 'type']>>, added: Array<[string, string] | [string, string, 'type']>): ImportEdgeDelta {
  const adj: ImportEdgeDelta['head'] = new Map();
  for (const [from, tos] of Object.entries(head)) {
    adj.set(from, new Map(tos.map((t): [string, { typeOnly: boolean }] => (Array.isArray(t) ? [t[0], { typeOnly: true }] : [t, { typeOnly: false }]))));
  }
  return {
    head: adj,
    added: added.map(([from, to, t]) => ({ from, to, typeOnly: t === 'type' })),
    runtimeAdded: added.filter(([, , t]) => t !== 'type').map(([from, to]) => ({ from, to })),
    nodes: [...new Set([...Object.keys(head), ...Object.values(head).flat().map(t => (Array.isArray(t) ? t[0] : t))])].sort(),
    notAssessed: [],
  };
}

describe('introducedCycles (cycle-introduced)', () => {
  it('names the cycle an added edge closes, starting at its smallest file', () => {
    const r = introducedCycles(delta({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': ['src/a.ts'] }, [['src/b.ts', 'src/a.ts']]));
    expect(r.findings.map(f => [f.code, f.subject, f.severity])).toEqual([['cycle-introduced', 'src/a.ts → src/b.ts → src/a.ts', 'warning']]);
  });

  it('a cycle made only of base edges is never reported, even beside an added edge', () => {
    // c ↔ d is at the base; the diff adds a → c, which closes nothing.
    const r = introducedCycles(delta({ 'src/a.ts': ['src/c.ts'], 'src/c.ts': ['src/d.ts'], 'src/d.ts': ['src/c.ts'] }, [['src/a.ts', 'src/c.ts']]));
    expect(r.findings).toEqual([]);
  });

  it('a longer base path closed by one added edge is one cycle, the shortest one', () => {
    const r = introducedCycles(delta({
      'src/a.ts': ['src/b.ts', 'src/x.ts'], 'src/b.ts': ['src/c.ts'], 'src/x.ts': ['src/y.ts'], 'src/y.ts': ['src/c.ts'], 'src/c.ts': ['src/a.ts'],
    }, [['src/c.ts', 'src/a.ts']]));
    expect(r.findings.map(f => f.subject)).toEqual(['src/a.ts → src/b.ts → src/c.ts → src/a.ts']);
  });

  it('two added edges of one cycle report it once', () => {
    const r = introducedCycles(delta({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': ['src/a.ts'] }, [['src/a.ts', 'src/b.ts'], ['src/b.ts', 'src/a.ts']]));
    expect(r.findings).toHaveLength(1);
  });

  it('a type-only import closes no runtime cycle', () => {
    expect(introducedCycles(delta({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': [['src/a.ts', 'type']] }, [['src/b.ts', 'src/a.ts', 'type']])).findings).toEqual([]);
    // The added edge is runtime, but the way back is type-only.
    expect(introducedCycles(delta({ 'src/a.ts': [['src/b.ts', 'type']], 'src/b.ts': ['src/a.ts'] }, [['src/b.ts', 'src/a.ts']])).findings).toEqual([]);
  });

  it('caps the candidates and counts the rest', () => {
    const head: Record<string, string[]> = {};
    const added: Array<[string, string]> = [];
    for (let i = 0; i < 45; i++) {
      head[`m${i}/a.ts`] = [`m${i}/b.ts`];
      head[`m${i}/b.ts`] = [`m${i}/a.ts`];
      added.push([`m${i}/b.ts`, `m${i}/a.ts`]);
    }
    const r = introducedCycles(delta(head, added));
    expect(r.findings).toHaveLength(40);
    expect(r.omitted).toBe(5);
  });
});

describe('detectSelfIdentifyingSecrets', () => {
  const gh = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const anthropic = ['sk', '-ant-', 'api03-Ab3dEf9hIjKl2nOpQr7tUv'].join('');

  it('finds a provider key by its shape, once, and never returns its text', () => {
    const found = detectSelfIdentifyingSecrets(`const a = '${gh}'; const b = "${anthropic}";`);
    expect(found.map(f => f.kind)).toEqual(['api-key', 'api-key']);
    expect(JSON.stringify(found)).not.toContain('A1b2C3');
  });

  it('a match must start a token: a longer word that contains the shape is not a key', () => {
    expect(detectSelfIdentifyingSecrets('const name = "risk-assessment-component-name-long";')).toEqual([]);
    expect(detectSelfIdentifyingSecrets(`x${gh}`)).toEqual([]);
  });

  it('name-based patterns are not used: a variable named token is not a credential', () => {
    expect(detectSelfIdentifyingSecrets('const password = this.passwordFromConfig;')).toEqual([]);
    expect(detectSelfIdentifyingSecrets("headers: { Authorization: `Bearer ${this.apiToken}` }")).toEqual([]);
  });

  it('recognizes an AWS access key id, and a private-key block from its opening line alone', () => {
    expect(detectSelfIdentifyingSecrets(`id = ${['AKIA', 'Q7RT2VX9MK4PL8NB'].join('')}`).map(f => f.kind)).toEqual(['cloud-credential']);
    expect(detectSelfIdentifyingSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----').map(f => f.kind)).toEqual(['private-key']);
    // Scanned line by line, a key block still shows on its first line.
    expect(detectSelfIdentifyingSecrets('-----BEGIN OPENSSH PRIVATE KEY-----').map(f => f.kind)).toEqual(['private-key']);
  });

  it('a placeholder or a slug with a key prefix is not a key', () => {
    expect(detectSelfIdentifyingSecrets('OPENAI_API_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxx')).toEqual([]);
    expect(detectSelfIdentifyingSecrets('see /docs/sk-learn-preprocessing-standard-scaler')).toEqual([]);
    expect(detectSelfIdentifyingSecrets(`token: ${['gh', 'p_', 'x'.repeat(36)].join('')}`)).toEqual([]);
  });
});

describe('addedSecrets (secret-added)', () => {
  const key = ['gh', 'p_', 'Zq7RtY2vX9mK4pL8nB3cD6fG1hJ5kW0sA2eU'].join('');

  it('a credential the base already held is not new when its line is edited (round 2)', async () => {
    const added = { lines: new Map([['src/a.ts', [{ line: 1, text: `const k = "${key}"; // legacy` }]]]), notRead: [] };
    expect((await addedSecrets(added, () => false, async () => `const k = "${key}";\n`)).findings).toEqual([]);
    // Another key on that line is new.
    expect((await addedSecrets(added, () => false, async () => 'const k = "";\n')).findings).toHaveLength(1);
    // The base could not be read: reported, and said.
    const unread = await addedSecrets(added, () => false, async () => undefined);
    expect(unread.findings).toHaveLength(1);
    expect(unread.boundaries.join(' ')).toContain('could not be read, so whether the credential was already there is not known');
  });

  it('a private-key opening line counts only with key material after it (round 2)', async () => {
    const header = '-----BEGIN RSA PRIVATE KEY-----';
    const code = { lines: new Map([['src/pem.ts', [{ line: 4, text: `if (pem.startsWith('${header}')) return true;` }]]]), notRead: [] };
    expect((await addedSecrets(code, () => false)).findings).toEqual([]);
    const block = { lines: new Map([['keys/id_rsa', [{ line: 1, text: header }, { line: 2, text: 'MIIEowIBAAKCAQEA0vx7agoebGcQSuuPiLJXZpt' }]]]), notRead: [] };
    expect((await addedSecrets(block, () => false)).findings.map(f => f.discriminator?.split(':')[0])).toEqual(['private-key']);
  });

  it('a credential keeps one identity when other text on its line changes (round 4)', async () => {
    const at = (text: string) => addedSecrets({ lines: new Map([['src/a.ts', [{ line: 1, text }]]]), notRead: [] }, () => false);
    const a = (await at(`const token = '${key}';`)).findings[0].discriminator;
    const b = (await at(`export const apiToken = '${key}'; // moved`)).findings[0].discriminator;
    expect(a).toBe(b);
    expect(a).not.toContain(key.slice(4, 12));
  });

  it('skipping test files by design does not make the check partial (round 4)', async () => {
    const r = await addedSecrets({ lines: new Map([['src/a.test.ts', [{ line: 1, text: 'x' }]]]), notRead: [] }, f => f.endsWith('.test.ts'));
    expect(r.partial).toBeUndefined();
    expect(r.boundaries).toEqual(['Added lines in 1 test file(s) were not scanned for credentials.']);
  });

  it('documented examples and date slugs are not keys (round 2)', async () => {
    for (const text of ['AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE', "const rollout = 'sk-2024-11-28-migration-v2-rollout';"]) {
      expect((await addedSecrets({ lines: new Map([['README.md', [{ line: 1, text }]]]), notRead: [] }, () => false)).findings, text).toEqual([]);
    }
  });

  it('names file, line, and kind, never the value; skips test files and says so', async () => {
    const added = new Map([
      ['src/k.ts', [{ line: 1, text: 'export const x = 1;' }, { line: 2, text: `export const t = '${key}';` }]],
      ['src/k.test.ts', [{ line: 4, text: `const fixture = '${key}';` }]],
    ]);
    const r = await addedSecrets({ lines: added, notRead: [] }, f => f.endsWith('.test.ts'));
    expect(r.findings.map(f => [f.code, f.subject, f.discriminator?.split(':')[0], f.location])).toEqual([['secret-added', 'src/k.ts', 'api-key', { path: 'src/k.ts', line: 2 }]]);
    expect(r.findings[0].message).toBe('src/k.ts:2 adds text that matches the api-key credential pattern (the value is not repeated here).');
    expect(JSON.stringify(r)).not.toContain(key);
    expect(r.boundaries).toEqual(['Added lines in 1 test file(s) were not scanned for credentials.']);
  });

  it('a line too long to scan is disclosed, not read as clean', async () => {
    const r = await addedSecrets({ lines: new Map([['dist/app.js', [{ line: 1, text: 'x'.repeat(5000) }]]]), notRead: [] }, () => false);
    expect(r.findings).toEqual([]);
    expect(r.boundaries[0]).toContain('1 added line(s) over 4096 characters were not scanned');
  });
});

describe('addedLineText: the lines this diff adds, against the merge-base (review round 1)', () => {
  const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e' };
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const git = (root: string, ...args: string[]) => String(execFileSync('git', args, { cwd: root, env: GIT_ENV }));
  const put = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  const repo = (files: Record<string, string>) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'oladded-')));
    dirs.push(root);
    for (const [rel, text] of Object.entries(files)) put(root, rel, text);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base');
    return root;
  };
  const changed = (root: string, base: string): DiffFile[] => git(root, '-c', 'core.quotePath=false', 'diff', '--name-status', '-M', base).trim().split('\n').filter(Boolean).map(l => {
    const [st, a, b] = l.split('\t');
    return st.startsWith('R') ? { path: b, oldPath: a, status: 'renamed' } : { path: a, status: st === 'D' ? 'deleted' : st === 'A' ? 'added' : 'modified' };
  });
  const texts = (r: Awaited<ReturnType<typeof addedLineText>>) => Object.fromEntries([...r.lines].map(([f, ls]) => [f, ls.map(l => `${l.line}:${l.text}`)]));

  it('a line the base branch removed after the fork is not this diff\'s', async () => {
    const root = repo({ 'c.ts': 'const a = 1;\nconst keep = 2;\n' });
    const fork = git(root, 'rev-parse', 'HEAD').trim();
    git(root, 'checkout', '-q', '-b', 'work');
    // main moves on and drops a line the branch still has.
    git(root, 'checkout', '-q', 'main');
    put(root, 'c.ts', 'const a = 1;\n');
    git(root, 'commit', '-qam', 'main drops keep');
    git(root, 'checkout', '-q', 'work');
    put(root, 'c.ts', 'const a = 10;\nconst keep = 2;\n');
    expect(texts(await addedLineText(root, fork, [{ path: 'c.ts', status: 'modified' }], []))).toEqual({ 'c.ts': ['1:const a = 10;'] });
  });

  it('a renamed file adds only its edited lines; a file moved without git sees none of its moved lines', async () => {
    const root = repo({ 'old.ts': 'const one = 1;\nconst two = 2;\n', 'gone.ts': 'export const x = 1;\nexport const y = 2;\n' });
    git(root, 'mv', 'old.ts', 'renamed.ts');
    put(root, 'renamed.ts', 'const one = 1;\nconst two = 2;\nconst three = 3;\n');
    // An unstaged move: delete plus an untracked file with the same lines and one new one.
    renameSync(join(root, 'gone.ts'), join(root, 'moved.ts'));
    put(root, 'moved.ts', 'export const x = 1;\nexport const y = 2;\nexport const z = 3;\n');
    const files = [...changed(root, 'HEAD'), { path: 'moved.ts', status: 'added' }];
    expect(texts(await addedLineText(root, 'HEAD', files, ['moved.ts']))).toEqual({ 'renamed.ts': ['3:const three = 3;'], 'moved.ts': ['3:export const z = 3;'] });
  });

  it('reads the lines whatever the content and the user\'s git config', async () => {
    const root = repo({ 'a b.ts': 'x\n', 'café.ts': 'x\n', 'evil.ts': 'x\n' });
    put(root, 'a b.ts', 'x\nspaced\n');
    put(root, 'café.ts', 'x\naccent\n');
    // An added line that starts with "++ b/" is content, not a file header.
    put(root, 'evil.ts', 'x\n++ b/other.ts\nafter\n');
    git(root, 'config', 'diff.mnemonicPrefix', 'true');
    git(root, 'config', 'diff.noprefix', 'true');
    const r = await addedLineText(root, 'HEAD', changed(root, 'HEAD'), []);
    expect(texts(r)).toEqual({ 'a b.ts': ['2:spaced'], 'café.ts': ['2:accent'], 'evil.ts': ['2:++ b/other.ts', '3:after'] });
    expect(r.notRead).toEqual([]);
  });

  it('a file it cannot read is listed, never dropped', async () => {
    const root = repo({ 'a.ts': 'x\n' });
    put(root, 'big.txt', 'y'.repeat(1024 * 1024 + 10));
    put(root, 'bin.dat', 'a\0b');
    const r = await addedLineText(root, 'HEAD', [], ['big.txt', 'bin.dat']);
    expect(r.notRead.map(n => n.file).sort()).toEqual(['big.txt', 'bin.dat']);
  });
});

describe('parseAddedLines', () => {
  it('ends a hunk by its counts, so a +++ content line is not a header', () => {
    const diff = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1,0 +2,2 @@', '+++ b/fake.ts', '+real', '@@ -5 +7 @@', '-old', '+new'].join('\n');
    expect([...parseAddedLines(diff).lines]).toEqual([['x.ts', [{ line: 2, text: '++ b/fake.ts' }, { line: 3, text: 'real' }, { line: 7, text: 'new' }]]]);
  });
  it('unquotes a C-quoted path', () => {
    expect(unquoteGitPath('"caf\\303\\251 \\"q\\".ts"')).toBe('café "q".ts');
  });
});
