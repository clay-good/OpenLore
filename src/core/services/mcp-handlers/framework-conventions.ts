/**
 * Functions a framework calls by file and export name, as liveness roots (change:
 * root-nextjs-conventions). Next.js calls `getServerSideProps` in `pages/`, `generateMetadata` in
 * `app/**\/page.tsx`, `middleware` in `middleware.ts` and so on. Nothing in the repository calls them,
 * so without this they read as dead.
 *
 * A function is a root only when all of these hold, so a false root (real dead code made to look
 * live) needs a file that breaks Next.js's own rules:
 * - the app root (the directory that holds `pages/`, `app/`, `src/pages/` or `src/app/`) has a
 *   `next.config.*` file, or a `package.json` that depends on `next`;
 * - the file sits where Next.js reads it, and the export name is one Next.js calls in that file;
 * - the file's text exports the function by that name (or as its default export).
 */

import { maskNonCode } from '../../analyzer/code-mask.js';
import { escapeRegExp } from '../../../utils/misc.js';
import type { FunctionNode } from '../../analyzer/call-graph-types.js';

/** Reads a repository file: its text, '' when absent, null when it cannot be read. */
type Reader = (filePath: string) => Promise<string | null>;

const SOURCE_FILE = /\.(?:[jt]sx?|mjs)$/;
const PAGE_DATA = ['getServerSideProps', 'getStaticProps', 'getStaticPaths'];
const APP_SEGMENT_FILES = new Set([
  'page', 'layout', 'template', 'loading', 'error', 'global-error', 'not-found', 'default', 'route',
  'opengraph-image', 'twitter-image', 'icon', 'apple-icon', 'sitemap', 'robots', 'manifest',
]);
const APP_EXPORTS = ['generateMetadata', 'generateStaticParams', 'generateViewport', 'generateImageMetadata', 'generateSitemaps'];
const ROUTE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const NEXT_CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts', 'next.config.mts'];

/**
 * Where Next.js reads `filePath`, and the export names it calls there; null when it reads no such
 * file. `appRoot` is the directory (with trailing slash, or '') whose config makes it a Next.js app.
 */
export function nextConventionFor(filePath: string): { appRoot: string; place: string; names: Set<string>; callsDefault: boolean } | null {
  const path = filePath.replace(/\\/g, '/');
  if (!SOURCE_FILE.test(path)) return null;
  const stem = path.slice(path.lastIndexOf('/') + 1).replace(SOURCE_FILE, '');
  // `middleware.ts` and `instrumentation.ts` sit at the app root or in its `src/`.
  const top = /^((?:[^/]+\/)*?)(?:src\/)?(middleware|instrumentation)\.[^/]+$/.exec(path);
  if (top) {
    return top[2] === 'middleware'
      ? { appRoot: top[1], place: 'Next.js middleware', names: new Set(['middleware']), callsDefault: true }
      : { appRoot: top[1], place: 'Next.js instrumentation', names: new Set(['register', 'onRequestError']), callsDefault: false };
  }
  const m = /^((?:[^/]+\/)*?)(?:src\/)?(pages|app)\/(.+)$/.exec(path);
  if (!m) return null;
  const [, appRoot, router, rest] = m;
  if (router === 'pages') {
    if (rest.startsWith('api/')) return { appRoot, place: 'a Next.js API route', names: new Set(['config']), callsDefault: true };
    return { appRoot, place: 'a Next.js page', names: new Set(PAGE_DATA), callsDefault: true };
  }
  if (!APP_SEGMENT_FILES.has(stem)) return null;
  const names = new Set(APP_EXPORTS);
  if (stem === 'route') for (const method of ROUTE_METHODS) names.add(method);
  return { appRoot, place: `a Next.js \`${stem}\` file`, names, callsDefault: stem !== 'route' };
}

/** Whether the app root is a Next.js app: a `next.config.*`, or a `package.json` that depends on `next`. */
async function isNextApp(appRoot: string, read: Reader): Promise<boolean> {
  for (const config of NEXT_CONFIGS) if (await read(`${appRoot}${config}`)) return true;
  const manifest = await read(`${appRoot}package.json`);
  if (!manifest) return false;
  try {
    const pkg = JSON.parse(manifest) as Record<string, unknown>;
    return ['dependencies', 'devDependencies', 'peerDependencies'].some(key => {
      const deps = pkg[key];
      return deps !== null && typeof deps === 'object' && Object.hasOwn(deps, 'next');
    });
  } catch {
    return false;
  }
}

/** Whether `masked` (code with comments and strings blanked) exports `name` by that name, or as its default export. */
function exportsAs(masked: string, name: string, asDefault: boolean): 'named' | 'default' | null {
  const n = escapeRegExp(name);
  if (new RegExp(String.raw`\bexport\s+(?:async\s+)?function\s*\*?\s*${n}\b|\bexport\s+(?:const|let|var)\s+${n}\b`).test(masked)) return 'named';
  if (new RegExp(String.raw`\bexport\s*\{[^}]*\b(?:${n}\s*(?:[,}]|$)|\w+\s+as\s+${n}\b)`).test(masked)) return 'named';
  if (asDefault && new RegExp(String.raw`\bexport\s+default\s+(?:async\s+)?(?:function\s*\*?\s*${n}\b|${n}\s*(?:;|$))`, 'm').test(masked)) return 'default';
  return null;
}

/**
 * The functions among `nodes` that Next.js calls by convention, each with the reason. Reads only
 * the files and manifests of nodes whose path matches a convention.
 */
export async function nextConventionRoots(nodes: readonly FunctionNode[], read: Reader): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const apps = new Map<string, Promise<boolean>>();
  const maskedFiles = new Map<string, string>();
  for (const n of nodes) {
    if (n.isTest || n.className) continue;
    const convention = nextConventionFor(n.filePath);
    if (!convention) continue;
    let isApp = apps.get(convention.appRoot);
    if (!isApp) apps.set(convention.appRoot, isApp = isNextApp(convention.appRoot, read));
    if (!(await isApp)) continue;
    let masked = maskedFiles.get(n.filePath);
    if (masked === undefined) {
      const text = await read(n.filePath);
      maskedFiles.set(n.filePath, masked = text ? maskNonCode(text, 'js') : '');
    }
    if (!masked) continue;
    const how = exportsAs(masked, n.name, convention.callsDefault);
    if (how === 'default') out.set(n.id, `it is the default export of ${convention.place}, which Next.js calls`);
    else if (how === 'named' && convention.names.has(n.name)) out.set(n.id, `Next.js calls the \`${n.name}\` export of ${convention.place}`);
  }
  return out;
}
