/**
 * Functions a framework calls by file and export name, as liveness roots (change:
 * root-nextjs-conventions). Next.js calls `getServerSideProps` in `pages/`, `generateMetadata` in
 * `app/**\/page.tsx`, `middleware` in `middleware.ts` and so on. Nothing in the repository calls them,
 * so without this they read as dead.
 *
 * A function is a root only when all of these hold, so a false root (real dead code made to look
 * live) needs a file that breaks Next.js's own rules:
 * - the nearest directory above the file that is a Next.js app (a `next.config.*` file, or a
 *   `package.json` with `next` in `dependencies` or `devDependencies`) is its app root;
 * - relative to that root, the file sits where Next.js reads it (`pages/`, an `app/` special file
 *   outside a `_private` folder, `middleware`, `proxy`, `instrumentation`; `src/pages` and `src/app`
 *   only when the root has no `pages/` or `app/`), with one of the app's page extensions;
 * - the function is declared at the top level and the file exports it under a name Next.js calls
 *   in that kind of file, as its default export, or passes it to the default export
 *   (`export default memo(Page)`).
 */

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { maskNonCode } from '../../analyzer/code-mask.js';
import type { FunctionNode } from '../../analyzer/call-graph-types.js';

/** Reads a repository file: its text, '' when absent, null when it cannot be read. */
type Reader = (filePath: string) => Promise<string | null>;
/** What a repository path is: a file, a directory, or nothing. */
type Stat = (path: string) => Promise<'file' | 'dir' | null>;

/** Next.js's default `pageExtensions`. */
const DEFAULT_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js'];
const NEXT_CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts', 'next.config.mts'];
const ROUTE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const PAGE_DATA = ['getServerSideProps', 'getStaticProps', 'getStaticPaths'];
const SEGMENT_DATA = ['generateMetadata', 'generateViewport', 'generateStaticParams'];
const IMAGE_FILES = ['opengraph-image', 'twitter-image', 'icon', 'apple-icon'];

type FileSpec = { names: string[]; callsDefault: boolean };
/** The export names Next.js calls in each `app/` special file, beside `default` where it calls that. */
const APP_FILES = new Map<string, FileSpec>([
  ['page', { names: SEGMENT_DATA, callsDefault: true }],
  ['layout', { names: SEGMENT_DATA, callsDefault: true }],
  ['route', { names: [...ROUTE_METHODS, 'generateStaticParams'], callsDefault: false }],
  ['sitemap', { names: ['generateSitemaps'], callsDefault: true }],
  ...IMAGE_FILES.map((f): [string, FileSpec] => [f, { names: ['generateImageMetadata'], callsDefault: true }]),
  ...['template', 'loading', 'error', 'global-error', 'not-found', 'global-not-found', 'forbidden', 'unauthorized', 'default', 'robots', 'manifest']
    .map((f): [string, FileSpec] => [f, { names: [], callsDefault: true }]),
]);
/** Files at the app root (or its `src/`), and the export names Next.js calls in them. */
const ROOT_FILES = new Map<string, FileSpec>([
  ['middleware', { names: ['middleware'], callsDefault: true }],
  ['proxy', { names: ['proxy'], callsDefault: true }],
  ['instrumentation', { names: ['register', 'onRequestError'], callsDefault: false }],
  ['instrumentation-client', { names: ['onRouterTransitionStart'], callsDefault: false }],
  // `@next/mdx` with the App Router requires it.
  ['mdx-components', { names: ['useMDXComponents'], callsDefault: false }],
]);

interface NextApp {
  extensions: string[];
  /** Whether the root itself has `pages/` and `app/` (so `src/pages` and `src/app` are ignored). */
  rootPages: boolean;
  rootApp: boolean;
}

/** What one file exports, read once. */
interface FileExports {
  /** Local binding → the names it is exported as. */
  named: Map<string, Set<string>>;
  /** Identifiers that are, or are passed to, the default export. */
  defaults: Set<string>;
}

/** The `pageExtensions` a Next.js config sets: the list, or null when set in a form not read. */
function pageExtensions(config: string): string[] | null | undefined {
  const masked = maskNonCode(config, 'js');
  const at = masked.search(/\bpageExtensions\b/);
  if (at < 0) return undefined;
  const list = /^pageExtensions\s*:\s*\[([^\]]*)\]/.exec(config.slice(at));
  if (!list) return null;
  const items = list[1].split(',').map(s => s.trim()).filter(Boolean);
  const strings = items.map(s => /^(['"`])([\w.-]+)\1$/.exec(s)?.[2]);
  return strings.every((s): s is string => !!s) ? strings : null;
}

/** Whether `dir` (with trailing slash, or '') is a Next.js app, with how it reads files. */
async function nextAppAt(dir: string, read: Reader, stat: Stat): Promise<NextApp | null> {
  let extensions: string[] | null | undefined;
  let found = false;
  for (const config of NEXT_CONFIGS) {
    if ((await stat(`${dir}${config}`)) !== 'file') continue;
    found = true;
    const text = await read(`${dir}${config}`);
    // An unread config may set pageExtensions: accept any source file rather than miss a page.
    extensions = text === null ? null : pageExtensions(text);
    break;
  }
  if (!found) {
    const manifest = await read(`${dir}package.json`);
    if (!manifest) return null;
    try {
      const pkg = JSON.parse(manifest) as Record<string, unknown>;
      found = ['dependencies', 'devDependencies'].some(key => {
        const deps = pkg[key];
        return deps !== null && typeof deps === 'object' && Object.hasOwn(deps, 'next');
      });
    } catch {
      return null;
    }
    if (!found) return null;
  }
  return {
    // A config this reader cannot follow: any source extension, so no page is missed.
    extensions: extensions === undefined ? DEFAULT_EXTENSIONS : extensions ?? ['tsx', 'ts', 'jsx', 'js', 'mjs', 'cjs', 'mts', 'cts', 'mdx'],
    rootPages: (await stat(`${dir}pages`)) === 'dir',
    rootApp: (await stat(`${dir}app`)) === 'dir',
  };
}

/** `rest` without its page extension, or null when it has none of the app's. */
function stripExtension(rest: string, extensions: readonly string[]): string | null {
  let best: string | null = null;
  for (const ext of extensions) {
    if (rest.endsWith(`.${ext}`) && (best === null || ext.length > best.length)) best = ext;
  }
  return best === null ? null : rest.slice(0, -best.length - 1);
}

/** Where Next.js reads `rel` (a path under the app root), and what it calls there; null when it does not. */
export function nextConventionFor(rel: string, app: NextApp): { place: string; names: Set<string>; callsDefault: boolean } | null {
  const bare = stripExtension(rel, app.extensions);
  if (bare === null) return null;
  const top = /^(?:src\/)?([^/]+)$/.exec(bare);
  if (top && ROOT_FILES.has(top[1])) {
    const spec = ROOT_FILES.get(top[1])!;
    return { place: `Next.js \`${top[1]}\``, names: new Set(spec.names), callsDefault: spec.callsDefault };
  }
  const m = /^(src\/)?(pages|app)\/(.+)$/.exec(bare);
  if (!m) return null;
  const [, src, router, inner] = m;
  // Next.js reads `src/pages` and `src/app` only when the root has no `pages/` or `app/`.
  if (src && (app.rootPages || app.rootApp)) return null;
  if (router === 'pages') {
    if (inner.startsWith('api/')) return { place: 'a Next.js API route', names: new Set(), callsDefault: true };
    if (inner === '_app') return { place: 'the Next.js `_app` page', names: new Set(['reportWebVitals']), callsDefault: true };
    return { place: 'a Next.js page', names: new Set(PAGE_DATA), callsDefault: true };
  }
  const segments = inner.split('/');
  const stem = segments.pop()!;
  // A `_private` folder is not routed.
  if (segments.some(s => s.startsWith('_'))) return null;
  const spec = APP_FILES.get(stem);
  if (!spec) return null;
  return { place: `a Next.js \`${stem}\` file`, names: new Set(spec.names), callsDefault: spec.callsDefault };
}

/** A {@link Stat} over the repository at `absDir`. A link is neither a file nor a directory. */
export function repoStat(absDir: string): Stat {
  return async (path: string) => {
    const st = await lstat(join(absDir, path)).catch(() => null);
    return st?.isFile() ? 'file' : st?.isDirectory() ? 'dir' : null;
  };
}

const IDENT = String.raw`[A-Za-z_$][\w$]*`;

/** Longest export expression read: `export default wrap(X)`, `export const GET = wrap(handler)`. */
const MAX_EXPRESSION = 400;
/** Longest `export { … }` list read. */
const MAX_EXPORT_LIST = 4000;
const IDENT_IN = new RegExp(String.raw`(?<![\w$.])${IDENT}(?![\w$])`, 'g');

/**
 * The expression starting at `from`: up to a `;`, or the end of its line, but across lines while a
 * bracket is open (Prettier's `export default withAuth(\n  Page,\n)`). At most {@link MAX_EXPRESSION}.
 */
function expressionAt(text: string, from: number): string {
  let depth = 0;
  const end = Math.min(text.length, from + MAX_EXPRESSION);
  for (let i = from; i < end; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (--depth < 0) return text.slice(from, i); }
    else if (c === ';' || (c === '\n' && depth === 0)) return text.slice(from, i);
  }
  return text.slice(from, end);
}

/** What `code` exports, in one pass over it. */
function readExports(code: string, into: FileExports = { named: new Map(), defaults: new Set() }): FileExports {
  const { named, defaults } = into;
  const add = (local: string, as: string) => {
    const set = named.get(local) ?? new Set<string>();
    set.add(as);
    named.set(local, set);
  };
  // One `\s*` between tokens, never two adjacent: two would make a long blank run quadratic.
  const decl = new RegExp(String.raw`\bexport\s+(default\s+)?(?:async\s+)?(?:function(?:\s*\*)?\s*(${IDENT})|(?:const|let|var)\s+(${IDENT}))`, 'g');
  for (const m of code.matchAll(decl)) {
    const name = m[2] ?? m[3];
    if (m[1]) { defaults.add(name); continue; }
    add(name, name);
    // `export const GET = handler` / `= wrap(handler)`: Next.js calls what the value names.
    if (m[3]) {
      const eq = /^\s*(?::[^=\n]{0,200})?=(?!=)/.exec(code.slice(m.index + m[0].length, m.index + m[0].length + 210));
      if (eq) for (const id of expressionAt(code, m.index + m[0].length + eq[0].length).matchAll(IDENT_IN)) add(id[0], name);
    }
  }
  // `export { a, b as c }` — but not `export { x } from '…'`, whose names are another module's.
  for (const m of code.matchAll(/\bexport\s*\{/g)) {
    const open = m.index + m[0].length;
    const close = code.indexOf('}', open);
    if (close < 0) break;
    if (close - open > MAX_EXPORT_LIST || /^\s*from\b/.test(code.slice(close + 1, close + 40))) continue;
    for (const part of code.slice(open, close).split(',')) {
      const spec = new RegExp(String.raw`^\s*(${IDENT})(?:\s+as\s+(${IDENT}))?\s*$`).exec(part);
      if (!spec) continue;
      if (spec[2] === 'default') defaults.add(spec[1]);
      else add(spec[1], spec[2] ?? spec[1]);
    }
  }
  // `export default X;` or `export default wrap(memo(X), opts);` — every bare identifier in it.
  for (const m of code.matchAll(/\bexport\s+default\s+(?!(?:async\s+)?function\b|class\b)/g)) {
    for (const id of expressionAt(code, m.index + m[0].length).matchAll(IDENT_IN)) defaults.add(id[0]);
  }
  return into;
}

/** Exports that start a line (`export …` with only indentation before it). */
const LINE_EXPORT = /^[ \t]*export\b/gm;

/**
 * What a file exports. The masked text is read, so an `export` in a comment or string does not
 * count. A mask can over-run (a backtick in JSX text opens a "template" to the end of the file), so
 * when it hides an `export` that starts a line, those lines are read too: a false root is the safe
 * error, a missed one is a wrong "dead".
 */
function fileExports(text: string): FileExports {
  const masked = maskNonCode(text, 'js');
  const exp = readExports(masked);
  const raw = text.match(LINE_EXPORT)?.length ?? 0;
  if (raw > (masked.match(LINE_EXPORT)?.length ?? 0)) {
    const lines = text.split('\n').filter(l => /^[ \t]*export\b/.test(l)).join('\n');
    readExports(lines, exp);
  }
  return exp;
}

/** Whether `n` is declared at the top level of its file (its id has no enclosing scope). */
const isTopLevel = (n: FunctionNode): boolean => !n.className && !n.id.slice(n.id.lastIndexOf('::') + 2).includes('/');

/**
 * The functions among `nodes` that Next.js calls by convention, each with the reason. Reads only
 * the files, configs and manifests above nodes whose file could be one Next.js reads.
 */
export async function nextConventionRoots(nodes: readonly FunctionNode[], read: Reader, stat: Stat): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const apps = new Map<string, Promise<NextApp | null>>();
  const appAt = (dir: string) => {
    let got = apps.get(dir);
    if (!got) apps.set(dir, got = nextAppAt(dir, read, stat));
    return got;
  };
  const exportsOf = new Map<string, Promise<FileExports | null>>();
  for (const n of nodes) {
    if (n.isTest || !isTopLevel(n)) continue;
    const path = n.filePath.replace(/\\/g, '/');
    // Cheap filter first: only a path through `pages/` or `app/`, or a root-file name, is read further.
    if (!/(?:^|\/)(?:pages|app)\//.test(path) && !/(?:^|\/)(?:middleware|proxy|instrumentation(?:-client)?|mdx-components)\.[^/]+$/.test(path)) continue;
    // The nearest app root above the file.
    const dirs = path.split('/').slice(0, -1);
    let found: { rel: string; app: NextApp } | null = null;
    for (let i = dirs.length; i >= 0 && !found; i--) {
      const dir = dirs.slice(0, i).map(d => `${d}/`).join('');
      const app = await appAt(dir);
      if (app) found = { rel: path.slice(dir.length), app };
    }
    if (!found) continue;
    const convention = nextConventionFor(found.rel, found.app);
    if (!convention) continue;
    let ex = exportsOf.get(n.filePath);
    if (!ex) {
      exportsOf.set(n.filePath, ex = read(n.filePath).then(t => (t ? fileExports(t) : null)));
    }
    const exp = await ex;
    if (!exp) continue;
    const called = [...(exp.named.get(n.name) ?? [])].find(as => convention.names.has(as));
    if (called) {
      out.set(n.id, called === n.name
        ? `Next.js calls the \`${called}\` export of ${convention.place}`
        : `it is exported as \`${called}\`, which Next.js calls in ${convention.place}`);
    } else if (convention.callsDefault && exp.defaults.has(n.name)) {
      out.set(n.id, `it is, or is passed to, the default export of ${convention.place}, which Next.js calls`);
    }
  }
  return out;
}
