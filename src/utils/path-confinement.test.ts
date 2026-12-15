/**
 * Path confinement against an ANALYZED repository that ships hostile paths.
 *
 * Two vectors, both of which git will happily check out for a victim who clones:
 *   - `openspecPath` in the committed `.openlore/config.json` set to `../../..`
 *   - a committed SYMLINK inside `openspec/` pointing outside the repo
 *
 * The symlink cases are the ones a lexical-only check misses, and they were live:
 * `openspec/specs/<domain>/spec.md -> ~/.zshrc` was read, appended to and rewritten
 * by the decision syncer, and `openspec/decisions -> elsewhere` received ADRs.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, readlink, symlink, rm, realpath, open, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  UnconfinedWrite, assertDatabaseConfined, confinedCopyFile, confinedMkdir, confinedOpen, confinedRename, confinedRm,
  confinedRmSync, confinedUnlinkSync, confinedWriteFile, confinedWriteFileSync, makeTempDirSync, operatorFileWriteRoot,
  outputWriteRoot, removeTempDirSync,
} from './path-confinement.js';
import { confinedAtomicWriteFile, readFileConfined, readFileConfinedWithStat, recoverConfinedAtomicWriteFile, safeJoin, safeOpenspecDir, isConfinedPath } from './path-confinement.js';

let root: string;
let outside: string;

beforeAll(async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'openlore-confine-')));
  root = join(base, 'repo');
  outside = join(base, 'victim');
  await mkdir(join(root, 'openspec', 'specs', 'core'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.md'), '# victim secret\n');
  await writeFile(join(root, 'openspec', 'specs', 'core', 'spec.md'), '# real spec\n');
  // The hostile commits.
  await symlink(join(outside, 'secret.md'), join(root, 'openspec', 'escaping-spec.md'));
  await symlink(outside, join(root, 'openspec', 'escaping-dir'));
  // A DANGLING link: the target does not exist yet. `realpath` throws ENOENT on it,
  // which is the same error a plain not-yet-created write target produces — conflating
  // the two let a write follow the link and land outside the root.
  await symlink(join(outside, 'not-created-yet.md'), join(root, 'openspec', 'dangling.md'));
  // `self -> .` lets a path reach a link through a directory whose LEXICAL dirname
  // differs from its REAL one — the difference `readlink` is relative to.
  await symlink('.', join(root, 'self'));
  await symlink(join('..', 'victim', 'escaped.md'), join(root, 'rel-escape.md'));
  // An existing directory symlink pointing outside, for the hop-budget case.
  await symlink(outside, join(root, 'dirlink'));
  // Legitimate in-root links, including through a symlinked directory.
  await mkdir(join(root, 'sub', 'sub2'), { recursive: true });
  await symlink(join('sub', 'sub2'), join(root, 'godeep'));
  await symlink(join('..', '..', 'inroot-notyet.md'), join(root, 'sub', 'sub2', 'rel'));
});

afterAll(async () => {
  if (root) await rm(join(root, '..'), { recursive: true, force: true });
});

describe('safeJoin', () => {
  it('allows a legitimate in-root path', () => {
    expect(safeJoin(root, 'openspec/specs/core/spec.md')).toBe(
      join(root, 'openspec/specs/core/spec.md'),
    );
  });

  it('blocks lexical traversal', () => {
    expect(() => safeJoin(root, '../victim/secret.md')).toThrow(/Path traversal blocked/);
  });

  it('blocks a SYMLINKED FILE that resolves outside the root', () => {
    // The path is lexically inside the repo; only canonicalization catches it.
    expect(() => safeJoin(root, 'openspec/escaping-spec.md')).toThrow(/Path escape blocked/);
  });

  it('blocks a write target under a SYMLINKED DIRECTORY that points outside', () => {
    // The file does not exist yet — this is the ADR-creation shape, where
    // confinement must be decided on the nearest existing ancestor.
    expect(() => safeJoin(root, 'openspec/escaping-dir/adr-0001-x.md')).toThrow(
      /Path escape blocked/,
    );
  });

  it('blocks a DANGLING symlink whose target does not exist yet', async () => {
    // The realistic payload is a dotfile that does not exist on the victim's machine
    // (`~/.zshenv`), so the write CREATES it — code execution on the next shell start.
    expect(() => safeJoin(root, 'openspec/dangling.md')).toThrow(/Path escape blocked/);
    // And prove the primitive: the file must not appear outside the root.
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(outside, 'not-created-yet.md'))).toBe(false);
  });

  it('resolves a link target against its REAL directory, not its lexical one', () => {
    // `root/self -> .` + `root/rel-escape.md -> ../victim/escaped.md`. Lexically,
    // `self/rel-escape.md`'s dirname is `root/self`, so `../victim` looks in-root —
    // while the kernel resolves it from the real dir and lands outside. Blocked via
    // the padded path exactly as via the direct one.
    expect(() => safeJoin(root, 'rel-escape.md')).toThrow(/Path escape blocked/);
    expect(() => safeJoin(root, 'self/rel-escape.md')).toThrow(/Path escape blocked/);
    expect(() => safeJoin(root, 'self/self/self/rel-escape.md')).toThrow(/Path escape blocked/);
  });

  it('refuses rather than allows when the hop budget is exhausted', () => {
    // Depth is attacker-chosen, so exhaustion must fail CLOSED: returning the
    // un-canonicalized path would sail through the caller's startsWith check.
    const deep = (n: number): string => 'dirlink/' + 'x/'.repeat(n) + 'target.md';
    for (const n of [62, 63, 100, 200]) {
      expect(() => safeJoin(root, deep(n)), `depth ${n}`).toThrow(/Path escape blocked/);
    }
  });

  it('still allows a legitimate in-root link reached through a symlinked directory', () => {
    // The mirror of the lexical-dirname bug: resolving against the real directory
    // must not start REJECTING in-root links (it did, before the fix).
    expect(safeJoin(root, 'godeep/rel')).toBe(join(root, 'godeep/rel'));
    expect(safeJoin(root, 'sub/sub2/rel')).toBe(join(root, 'sub/sub2/rel'));
  });

  it('allows a not-yet-created write target inside the root', () => {
    expect(safeJoin(root, 'openspec/decisions/adr-0001-x.md')).toBe(
      join(root, 'openspec/decisions/adr-0001-x.md'),
    );
  });
});

describe('safeOpenspecDir', () => {
  it('passes through the default and a legitimate custom path', () => {
    expect(safeOpenspecDir(root, undefined)).toBe(join(root, 'openspec'));
    expect(safeOpenspecDir(root, '')).toBe(join(root, 'openspec'));
    expect(safeOpenspecDir(root, 'docs/specs')).toBe(join(root, 'docs/specs'));
  });

  it('falls back to the default when the repo config tries to escape', () => {
    // Fails soft rather than throwing: a poisoned value must not break the command,
    // it must simply not redirect it.
    expect(safeOpenspecDir(root, '../../../../etc')).toBe(join(root, 'openspec'));
    expect(safeOpenspecDir(root, '../victim')).toBe(join(root, 'openspec'));
  });

  it('neutralizes a symlinked openspec path', () => {
    expect(safeOpenspecDir(root, 'openspec/escaping-dir')).toBe(join(root, 'openspec'));
  });
});

describe('readFileConfined', () => {
  it.skipIf(process.platform !== 'win32')(
    'accepts Windows short-name paths when symlink paths are rejected',
    async ({ skip }) => {
      const aliasRoot = await mkdtemp(join(tmpdir(), 'openlore-confine-alias-'));
      try {
        await writeFile(join(aliasRoot, 'state.json'), '{"ok":true}');
        if ((await realpath(aliasRoot)) === aliasRoot) skip();
        await expect(readFileConfinedWithStat(aliasRoot, 'state.json', undefined, true))
          .resolves.toMatchObject({ content: '{"ok":true}' });
      } finally {
        await rm(aliasRoot, { recursive: true, force: true });
      }
    }
  );

  it('reads a stable in-root regular file through its confined descriptor', async () => {
    await expect(readFileConfined(root, 'openspec/specs/core/spec.md')).resolves.toBe('# real spec\n');
  });

  it('rejects an oversized file from descriptor metadata before returning content', async () => {
    await expect(readFileConfined(root, 'openspec/specs/core/spec.md', 2))
      .rejects.toThrow(/exceeds byte limit/);
  });

  it('returns UTF-8 content and post-read metadata from the confined descriptor', async () => {
    const result = await readFileConfinedWithStat(root, 'openspec/specs/core/spec.md');

    expect(result.content).toBe('# real spec\n');
    expect(result.stat.isFile()).toBe(true);
    expect(result.stat.size).toBe(Buffer.byteLength(result.content, 'utf-8'));
    expect(Number.isFinite(result.stat.mtimeMs)).toBe(true);
  });

  it('returns neither content nor metadata when the opened file changes during the read', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'changing.md');
    await writeFile(path, '# before\n');
    const probe = await open(path, 'r');
    const prototype = Object.getPrototypeOf(probe) as { readFile: (...args: unknown[]) => Promise<Buffer> };
    await probe.close();
    const originalReadFile = prototype.readFile;
    const readSpy = vi.spyOn(prototype, 'readFile').mockImplementationOnce(async function (
      this: { readFile: (...args: unknown[]) => Promise<Buffer> },
      ...args: unknown[]
    ) {
      const bytes = await originalReadFile.apply(this, args);
      await writeFile(path, '# after changed\n');
      return bytes;
    });

    try {
      await expect(readFileConfinedWithStat(root, 'openspec/specs/core/changing.md'))
        .rejects.toThrow(/changed during access/);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('refuses an escaping symlink before returning any bytes', async () => {
    await expect(readFileConfined(root, 'openspec/escaping-spec.md')).rejects.toThrow(/Path escape blocked/);
    await expect(readFileConfinedWithStat(root, 'openspec/escaping-spec.md')).rejects.toThrow(/Path escape blocked/);
  });

  it('rejects an in-root symlink when the caller disallows symlink paths', async () => {
    const alias = join(root, 'openspec', 'specs', 'core', 'aliased.md');
    await symlink(join(root, 'openspec', 'specs', 'core', 'spec.md'), alias);
    await expect(readFileConfinedWithStat(root, 'openspec/specs/core/aliased.md', undefined, true))
      .rejects.toThrow(/symbolic-link path component/);
  });
});

describe('confinedAtomicWriteFile expected identity', () => {
  it('recovers the original file after an interrupted conditional publication', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'recover-cas.md');
    const guard = join(root, 'openspec', 'specs', 'core', '.recover-cas.md.openlore-cas-backup.36b8f84d-0a96-4eeb-8694-73f7a330e775');
    const journal = join(root, 'recover-cas.journal');
    await writeFile(path, '# original\n');
    await rename(path, guard);
    await writeFile(journal, JSON.stringify({ guard: '.recover-cas.md.openlore-cas-backup.36b8f84d-0a96-4eeb-8694-73f7a330e775' }));

    await recoverConfinedAtomicWriteFile(root, path, journal);

    await expect(readFileConfined(root, 'openspec/specs/core/recover-cas.md'))
      .resolves.toBe('# original\n');
  });

  it('ignores repository files that only resemble recovery guards', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'no-journal.md');
    const guard = join(root, 'openspec', 'specs', 'core', '.no-journal.md.openlore-cas-backup.36b8f84d-0a96-4eeb-8694-73f7a330e775');
    const journal = join(root, 'missing-recovery.journal');
    await writeFile(guard, '# user file\n');

    await recoverConfinedAtomicWriteFile(root, path, journal);

    await expect(readFile(guard, 'utf-8')).resolves.toBe('# user file\n');
    await expect(readFile(path, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not treat a missing target parent as a missing recovery journal', async () => {
    const path = join(root, 'removed-parent', 'recover.md');
    const journal = join(root, 'recover-missing-parent.journal');
    const guardName = '.recover.md.openlore-cas-backup.36b8f84d-0a96-4eeb-8694-73f7a330e775';
    await writeFile(journal, JSON.stringify({ guard: guardName }));

    await expect(recoverConfinedAtomicWriteFile(root, path, journal)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(journal, 'utf-8')).resolves.toBe(JSON.stringify({ guard: guardName }));
  });

  it('keeps the journal when a post-rename read fails, then recovers', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'recover-after-read-error.md');
    const journal = join(root, 'recover-after-read-error.journal');
    await writeFile(path, '# original\n');
    const snapshot = await readFileConfinedWithStat(root, 'openspec/specs/core/recover-after-read-error.md');
    const probe = await open(path, 'r');
    const prototype = Object.getPrototypeOf(probe) as { readFile: (...args: unknown[]) => Promise<Buffer> };
    await probe.close();
    const readSpy = vi.spyOn(prototype, 'readFile').mockRejectedValueOnce(
      Object.assign(new Error('injected read failure'), { code: 'EIO' }),
    );

    try {
      await expect(confinedAtomicWriteFile(root, path, '# replacement\n', {
        expectedIdentity: snapshot.stat,
        expectedContent: snapshot.content,
        recoveryJournalPath: journal,
      })).rejects.toThrow(/injected read failure/);
    } finally {
      readSpy.mockRestore();
    }

    await recoverConfinedAtomicWriteFile(root, path, journal);
    await expect(readFile(path, 'utf-8')).resolves.toBe('# original\n');
  });

  it('never publishes a partial recovery journal when its write fails', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'partial-journal.md');
    const journal = join(root, 'partial-journal.journal');
    await writeFile(path, '# original\n');
    const snapshot = await readFileConfinedWithStat(root, 'openspec/specs/core/partial-journal.md');
    const probe = await open(path, 'r');
    const prototype = Object.getPrototypeOf(probe) as { writeFile: (...args: unknown[]) => Promise<void> };
    await probe.close();
    const originalWriteFile = prototype.writeFile;
    let calls = 0;
    const writeSpy = vi.spyOn(prototype, 'writeFile').mockImplementation(function (this: unknown, ...args: unknown[]) {
      calls += 1;
      if (calls === 2) return Promise.reject(Object.assign(new Error('injected journal write failure'), { code: 'EIO' }));
      return originalWriteFile.apply(this, args);
    });

    try {
      await expect(confinedAtomicWriteFile(root, path, '# replacement\n', {
        expectedIdentity: snapshot.stat,
        expectedContent: snapshot.content,
        recoveryJournalPath: journal,
      })).rejects.toThrow(/injected journal write failure/);
    } finally {
      writeSpy.mockRestore();
    }

    await expect(readFile(journal, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path, 'utf-8')).resolves.toBe('# original\n');
    await expect(confinedAtomicWriteFile(root, path, '# replacement\n', {
      expectedIdentity: snapshot.stat,
      expectedContent: snapshot.content,
      recoveryJournalPath: journal,
    })).resolves.toBeUndefined();
  });

  it('refuses to overwrite a regular file that changed after its confined read', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'cas.md');
    await writeFile(path, '# first\n');
    const snapshot = await readFileConfinedWithStat(root, 'openspec/specs/core/cas.md');
    await writeFile(path, '# concurrent user edit\n');

    await expect(confinedAtomicWriteFile(root, path, '# installer edit\n', {
      expectedIdentity: snapshot.stat,
    })).rejects.toThrow(/changed after it was read/);
    await expect(readFileConfined(root, 'openspec/specs/core/cas.md'))
      .resolves.toBe('# concurrent user edit\n');
  });

  it('preserves a replacement that lands during publication', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'cas-during-publish.md');
    await writeFile(path, '# first\n');
    const snapshot = await readFileConfinedWithStat(root, 'openspec/specs/core/cas-during-publish.md');
    const probe = await open(path, 'r');
    const prototype = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const originalSync = prototype.sync;
    const syncSpy = vi.spyOn(prototype, 'sync').mockImplementationOnce(async function (
      this: { sync: () => Promise<void> },
    ) {
      await originalSync.call(this);
      await writeFile(path, '# concurrent replacement\n');
    });
    try {
      await expect(confinedAtomicWriteFile(root, path, '# installer edit\n', {
        expectedIdentity: snapshot.stat,
      })).rejects.toThrow(/changed after it was read/);
      await expect(readFileConfined(root, 'openspec/specs/core/cas-during-publish.md'))
        .resolves.toBe('# concurrent replacement\n');
    } finally {
      syncSpy.mockRestore();
    }
  });

  it('refuses to overwrite a file created after an absent read', async () => {
    const path = join(root, 'openspec', 'specs', 'core', 'created-concurrently.md');
    await writeFile(path, '# concurrent create\n');
    await expect(confinedAtomicWriteFile(root, path, '# installer create\n', {
      expectedIdentity: null,
    })).rejects.toThrow(/created after it was read/);
  });
});

describe('isConfinedPath', () => {
  it('is the non-throwing predicate form used by directory walkers', () => {
    expect(isConfinedPath(root, join(root, 'openspec/specs/core/spec.md'))).toBe(true);
    expect(isConfinedPath(root, join(root, 'openspec/escaping-spec.md'))).toBe(false);
    expect(isConfinedPath(root, join(outside, 'secret.md'))).toBe(false);
  });
});

// Windows needs elevation to create symlinks; the resolver is platform-neutral.
describe.skipIf(process.platform === 'win32')('write primitives', () => {
  let repo: string;
  let victimDir: string;
  let victim: string;
  const VICTIM = 'victim content\n';

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'openlore-write-primitives-'));
    repo = join(base, 'repo');
    victimDir = join(base, 'victim');
    victim = join(victimDir, 'target');
    await mkdir(join(repo, '.openlore'), { recursive: true });
    await mkdir(victimDir);
    await writeFile(victim, VICTIM);
    await symlink(victim, join(repo, 'file-link'));
    await symlink(victimDir, join(repo, 'dir-link'));
    await symlink(join(victimDir, 'created'), join(repo, 'dangling'));
  });
  afterEach(async () => { await rm(join(repo, '..'), { recursive: true, force: true }); });

  const untouched = async () => {
    expect(await readdir(victimDir)).toEqual(['target']);
    expect(await readFile(victim, 'utf-8')).toBe(VICTIM);
  };

  it.each([
    ['confinedWriteFile through a file link', () => confinedWriteFile(repo, join(repo, 'file-link'), 'x')],
    ['confinedWriteFile through a dangling link', () => confinedWriteFile(repo, join(repo, 'dangling'), 'x')],
    ['confinedWriteFile below a linked folder', () => confinedWriteFile(repo, join(repo, 'dir-link', 'new'), 'x')],
    ['confinedWriteFileSync below a linked folder', async () => confinedWriteFileSync(repo, join(repo, 'dir-link', 'new'), 'x')],
    ['confinedWriteFile to a path outside', () => confinedWriteFile(repo, join(repo, '..', 'victim', 'new'), 'x')],
    ['confinedMkdir through a linked folder', () => confinedMkdir(repo, join(repo, 'dir-link', 'new'), { recursive: true })],
    ['confinedOpen for append through a link', () => confinedOpen(repo, join(repo, 'file-link'), 'a')],
    ['confinedCopyFile to a link', () => confinedCopyFile(repo, victim, join(repo, 'dangling'))],
    ['confinedRename out of the root', () => confinedRename(repo, join(repo, 'file-link'), join(repo, 'dir-link', 'new'))],
    ['confinedRename into the root', () => confinedRename(repo, join(repo, 'dir-link', 'target'), join(repo, 'stolen'))],
    ['confinedRm below a linked folder', () => confinedRm(repo, join(repo, 'dir-link', 'target'))],
    ['confinedUnlinkSync below a linked folder', async () => confinedUnlinkSync(repo, join(repo, 'dir-link', 'target'))],
    ['confinedRm of the root itself', () => confinedRm(repo, repo, { recursive: true })],
    ['confinedRm of the root through `..`', () => confinedRm(repo, join(repo, '.openlore', '..'), { recursive: true })],
  ])('refuses %s', async (_name, attempt) => {
    await expect((async () => attempt())()).rejects.toThrow(/Path escape blocked/);
    await untouched();
    expect(existsSync(join(repo, '.openlore'))).toBe(true);
  });

  it('removes a link itself and never its target', async () => {
    confinedRmSync(repo, join(repo, 'dir-link'), { recursive: true });
    confinedUnlinkSync(repo, join(repo, 'file-link'));
    expect(await readdir(repo)).toEqual(expect.not.arrayContaining(['dir-link', 'file-link']));
    await untouched();
  });

  it('resolves `..` against the real folder, so a link through a linked folder cannot escape', async () => {
    // `sneaky -> sub/../planted` reads as `<repo>/planted`, but `sub` is a link: the system goes to
    // the parent of the linked folder.
    await symlink(victimDir, join(repo, 'sub'));
    await symlink('sub/../planted', join(repo, 'sneaky')); // not `join`, which would remove the `..`
    expect(() => safeJoin(repo, 'sneaky')).toThrow(/Path escape blocked/);
    await expect(confinedWriteFile(repo, join(repo, 'sneaky'), 'x')).rejects.toThrow(/Path escape blocked/);
    expect(existsSync(join(repo, '..', 'planted'))).toBe(false);
  });

  it('writes through a link that stays in the repository, and keeps the link', async () => {
    await writeFile(join(repo, 'AGENTS.md'), 'old');
    await symlink('AGENTS.md', join(repo, 'CLAUDE.md'));
    await confinedWriteFile(repo, join(repo, 'CLAUDE.md'), 'new');
    expect(await readFile(join(repo, 'AGENTS.md'), 'utf-8')).toBe('new');
    expect(await readlink(join(repo, 'CLAUDE.md'))).toBe('AGENTS.md');
  });

  it('refuses a link into .git, where a write becomes a hook or configuration', async () => {
    await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
    await symlink(join('.git', 'hooks'), join(repo, 'generated'));
    await expect(confinedWriteFile(repo, join(repo, 'generated', 'pre-commit'), 'x')).rejects.toThrow(/into \.git/);
    expect(await readdir(join(repo, '.git', 'hooks'))).toEqual([]);
    // A caller that names .git itself (the hook installer) is not affected.
    await confinedWriteFile(repo, join(repo, '.git', 'hooks', 'pre-commit'), 'x');
  });

  it('refuses a root that is itself a planted link inside .openlore', async () => {
    const planted = join(repo, '.openlore', 'tokens');
    await symlink(victimDir, planted);
    await expect(confinedWriteFile(planted, join(planted, 'new'), 'x')).rejects.toThrow(/Path escape blocked/);
    expect(() => confinedUnlinkSync(planted, join(planted, 'target'))).toThrow(/Path escape blocked/);
    await untouched();
  });

  it('an exclusive create does not follow a link inside the repository', async () => {
    await writeFile(join(repo, 'real'), 'keep');
    await symlink('real', join(repo, 'alias'));
    await expect(confinedWriteFile(repo, join(repo, 'alias'), 'x', { flag: 'wx' })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(join(repo, 'real'), 'utf-8')).toBe('keep');
  });

  it('assertDatabaseConfined refuses a link at any depth of a database folder', async () => {
    const db = join(repo, '.openlore', 'analysis', 'vector-index');
    expect(() => assertDatabaseConfined(db)).not.toThrow(); // not built yet
    await mkdir(join(db, 'functions.lance'), { recursive: true });
    expect(() => assertDatabaseConfined(db)).not.toThrow();
    await symlink(victimDir, join(db, 'functions.lance', 'data'));
    expect(() => assertDatabaseConfined(db)).toThrow(/Path escape blocked/);
  });

  it('reads a relative path against the working directory, as node:fs does, not against the root', async () => {
    await mkdir(join(repo, 'pkg'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(join(repo, 'pkg'));
    try {
      await confinedWriteFile(repo, 'out.txt', 'x');
      await expect(confinedWriteFile(join(repo, 'pkg'), '../up.txt', 'x')).rejects.toThrow(/Path escape blocked/);
    } finally {
      cwd.mockRestore();
    }
    expect(existsSync(join(repo, 'pkg', 'out.txt'))).toBe(true);
    expect(existsSync(join(repo, 'out.txt'))).toBe(false);
  });

  it('treats two names of one folder as one folder (a Windows short name, or another letter case)', async () => {
    const other = repo.replace(/[^/\\]+$/, name => name.toUpperCase());
    if (other === repo || !existsSync(other)) return; // a case-sensitive filesystem has one name only
    await confinedWriteFile(repo, join(other, 'other-name.txt'), 'x');
    await confinedWriteFile(other, join(await realpath(repo), 'real-name.txt'), 'x');
    expect(existsSync(join(repo, 'other-name.txt'))).toBe(true);
    expect(existsSync(join(repo, 'real-name.txt'))).toBe(true);
    await expect(confinedWriteFile(other, join(victimDir, 'x.txt'), 'x')).rejects.toThrow(/Path escape blocked/);
  });

  it('assertDatabaseConfined refuses a linked database folder outside .openlore too', () => {
    expect(() => assertDatabaseConfined(join(repo, 'dir-link'))).toThrow(/Path escape blocked/);
  });

  it('picks the repository as the root of an output directory in .openlore, else the directory', () => {
    expect(outputWriteRoot(join(repo, '.openlore', 'analysis'))).toBe(repo);
    expect(outputWriteRoot(join(repo, 'out'), repo)).toBe(repo);
    expect(outputWriteRoot(join(repo, 'out'))).toBe(join(repo, 'out'));
    expect(operatorFileWriteRoot(repo, join(repo, 'report.json'))).toBe(repo);
    expect(operatorFileWriteRoot('/', '/x/y')).toBe('/');
    expect(operatorFileWriteRoot(repo, join(victimDir, 'report.json'))).toBeInstanceOf(UnconfinedWrite);
  });

  it('removeTempDir removes only what is in the system temp directory', () => {
    const dir = makeTempDirSync('openlore-write-primitives-tmp-');
    removeTempDirSync(dir);
    expect(existsSync(dir)).toBe(false);
    expect(() => removeTempDirSync(tmpdir())).toThrow(/Path escape blocked/);
    expect(() => removeTempDirSync(process.cwd())).toThrow(/Path escape blocked/);
  });
});
