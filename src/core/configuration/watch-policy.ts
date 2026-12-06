import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ignoreModule from 'ignore';
import { safeJoin } from '../../utils/path-confinement.js';
import { sanitizeForTerminal } from '../../utils/misc.js';
import { FilePolicyResolver, repositoryPath } from './policy.js';
const ignore =
  (ignoreModule as typeof ignoreModule & { default?: typeof ignoreModule }).default ?? ignoreModule;
/** Cached metadata only. No recursive survey and no work proportional to source bytes per event. */
export class ConfigurationWatchPolicy {
  private readonly cache = new Map<string, ReturnType<typeof ignore>>();
  private readonly legacy: ReturnType<typeof ignore>;
  constructor(
    private readonly root: string,
    readonly resolver: FilePolicyResolver,
    exclusions: string[] = []
  ) {
    this.legacy = ignore().add(exclusions);
  }
  invalidate(): void {
    this.cache.clear();
  }
  /**
   * @param openloreOnly load `.openlore-ignore` alone, for a path git vouched for. The vouch is
   * the author saying a `.gitignore` rule does not describe this file; it says nothing about
   * `.openlore-ignore`, which is the OPERATOR's boundary and outranks `git add -f` in the walk.
   * Returning early for a vouch dropped that file too, so the watcher would have indexed live a
   * path the walk refuses with reason `openlore-ignore` — the lane divergence inverted.
   */
  private scope(dir: string, openloreOnly = false): ReturnType<typeof ignore> {
    // A key no directory can collide with.
    const cacheKey = openloreOnly ? '\u0000openlore-ignore' : dir;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const matcher = ignore();
    for (const name of openloreOnly
      ? ['.openlore-ignore']
      : dir ? ['.gitignore'] : ['.gitignore', '.openlore-ignore']) {
      let fd: number | undefined;
      try {
        const path = safeJoin(this.root, join(dir, name));
        // O_NONBLOCK: a FIFO with this name must not block the event loop.
        fd = openSync(
          path,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
        );
        const info = fstatSync(fd);
        if (info.isFile() && info.size <= 64 * 1024) matcher.add(readFileSync(fd, 'utf8'));
        else this.skipped(join(dir, name), 'not a regular file of at most 64 KiB');
      } catch (error) {
        // This runs inside the watcher's `ignored` callback, where a throw stops live
        // indexing. An unreadable ignore file contributes no rules instead.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ELOOP')
          this.skipped(join(dir, name), code ?? 'unreadable');
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    // At the budget the matcher is still returned, only not kept.
    if (this.cache.size < 50_000) this.cache.set(cacheKey, matcher);
    return matcher;
  }
  private warned = false;
  private skipped(path: string, why: string): void {
    if (this.warned) return;
    this.warned = true;
    process.stderr.write(
      '[mcp-watcher] ignore file not applied to watch policy (' +
        why +
        '): ' +
        sanitizeForTerminal(path) +
        '\n'
    );
  }
  /**
   * @param gitVouched git tracks source on this path inside a folder whose name the walk would
   * skip. Then the repository's own ignore files are not evidence about it — `build/` in
   * `.gitignore` beside a force-added `build/shim.ts` is the normal shape of a committed build
   * folder — so the ignore-scope loop below is skipped for it, and ONLY that loop: the root
   * `.openlore-ignore`, the operator's `excludePatterns` and the file policies still decide. Without this the watcher's vouch
   * changed nothing: it was applied around `isGitignoredPath` and then undone here, by this
   * method re-reading the same `.gitignore`, so `analyze` indexed the file and every later edit
   * to it was dropped by the live lane.
   */
  admitted(path: string, directory = false, gitVouched = false): boolean {
    const rel = repositoryPath(path);
    if (!rel || rel === '.') return true;
    const key = rel + (directory && !rel.endsWith('/') ? '/' : '');
    if (this.legacy.ignores(key) || !this.resolver.admitted(rel, 'watch', true, directory))
      return false;
    if (gitVouched) return !this.scope('', true).ignores(key);
    const parts = dirname(rel)
      .split('/')
      .filter((p) => p && p !== '.');
    let base = '';
    for (let i = 0; i <= parts.length; i++) {
      if (this.scope(base).ignores(base ? key.slice(base.length + 1) : key)) return false;
      if (i < parts.length) base = base ? base + '/' + parts[i] : parts[i];
    }
    return true;
  }
}
