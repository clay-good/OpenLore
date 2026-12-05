import { describe, expect, it } from 'vitest';
import type { FunctionNode } from '../../analyzer/call-graph-types.js';
import { nextConventionFor, nextConventionRoots } from './framework-conventions.js';

const fn = (filePath: string, name: string, extra: Partial<FunctionNode> = {}): FunctionNode => ({
  id: `${filePath}::${name}`, name, filePath, isAsync: false, language: 'TypeScript', startIndex: 0, endIndex: 1, fanIn: 0, fanOut: 0, ...extra,
});
const NEXT_PKG = JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } });

/** A repository in memory: its files, and every directory above them. */
function fakeRepo(files: Record<string, string>) {
  const dirs = new Set<string>();
  for (const f of Object.keys(files)) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const read = async (p: string) => files[p] ?? '';
  const stat = async (p: string) => (p in files ? 'file' as const : dirs.has(p) ? 'dir' as const : null);
  return { read, stat };
}
const rootsOf = async (files: Record<string, string>, nodes: FunctionNode[]) => {
  const { read, stat } = fakeRepo(files);
  return nextConventionRoots(nodes, read, stat);
};
const APP = { extensions: ['tsx', 'ts', 'jsx', 'js'], rootPages: false, rootApp: false };

describe('nextConventionFor', () => {
  it.each([
    ['pages/users/[id].tsx', 'getServerSideProps'],
    ['src/pages/index.tsx', 'getStaticProps'],
    ['pages/_app.tsx', 'reportWebVitals'],
    ['app/dashboard/page.tsx', 'generateMetadata'],
    ['src/app/(shop)/[id]/layout.tsx', 'generateStaticParams'],
    ['app/api/users/route.ts', 'POST'],
    ['app/sitemap.ts', 'generateSitemaps'],
    ['app/icon.tsx', 'generateImageMetadata'],
    ['middleware.ts', 'middleware'],
    ['proxy.ts', 'proxy'],
    ['src/instrumentation.ts', 'register'],
    ['instrumentation-client.ts', 'onRouterTransitionStart'],
  ])('reads %s as a Next.js file that calls %s', (path, name) => {
    expect(nextConventionFor(path, APP)!.names.has(name)).toBe(true);
  });

  it.each([
    'app/components/Button.tsx', // not a special file
    'app/_private/page.tsx', // a private folder
    'app/dashboard/page.css',
    'app/api/users/route.py',
    'app/page.mjs', // not a default page extension
    'lib/pages.ts',
  ])('reads %s as no Next.js file', path => {
    expect(nextConventionFor(path, APP)).toBeNull();
  });

  it('gives each file kind only the names Next.js calls there', () => {
    expect(nextConventionFor('app/loading.tsx', APP)!.names.has('generateMetadata')).toBe(false);
    expect(nextConventionFor('app/api/route.ts', APP)!.callsDefault).toBe(false);
    expect(nextConventionFor('pages/index.tsx', APP)!.names.has('GET')).toBe(false);
    expect(nextConventionFor('pages/middleware.tsx', APP)!.place).toBe('a Next.js page');
  });

  it('ignores src/pages and src/app when the root has pages/ or app/', () => {
    expect(nextConventionFor('src/pages/x.tsx', { ...APP, rootPages: true })).toBeNull();
    expect(nextConventionFor('src/app/page.tsx', { ...APP, rootPages: true })).toBeNull();
  });

  it('honors pageExtensions', () => {
    const app = { ...APP, extensions: ['page.tsx', 'api.ts'] };
    expect(nextConventionFor('pages/util.tsx', app)).toBeNull();
    expect(nextConventionFor('pages/home.page.tsx', app)!.place).toBe('a Next.js page');
    expect(nextConventionFor('app/page.page.tsx', app)!.callsDefault).toBe(true);
  });
});

describe('nextConventionRoots', () => {
  const page = "import type { GetServerSideProps } from 'next';\nexport const getServerSideProps: GetServerSideProps = async () => ({ props: {} });\nfunction helper() {}\nexport default function UserPage() { return null; }\n";

  it('roots the functions Next.js calls in a Next.js app', async () => {
    const roots = await rootsOf({ 'package.json': NEXT_PKG, 'pages/u.tsx': page }, [fn('pages/u.tsx', 'getServerSideProps'), fn('pages/u.tsx', 'UserPage'), fn('pages/u.tsx', 'helper')]);
    expect(roots.get('pages/u.tsx::getServerSideProps')).toContain('Next.js calls the `getServerSideProps` export of a Next.js page');
    expect(roots.get('pages/u.tsx::UserPage')).toContain('default export of a Next.js page');
    expect(roots.has('pages/u.tsx::helper')).toBe(false);
  });

  it('roots nothing outside a Next.js app', async () => {
    const nodes = [fn('pages/u.tsx', 'getServerSideProps')];
    expect((await rootsOf({ 'package.json': '{"dependencies":{"react":"19"}}', 'pages/u.tsx': page }, nodes)).size).toBe(0);
    expect((await rootsOf({ 'package.json': 'not json', 'pages/u.tsx': page }, nodes)).size).toBe(0);
    // A library that only declares next as a peer is not an app.
    expect((await rootsOf({ 'package.json': '{"peerDependencies":{"next":"15"}}', 'pages/u.tsx': page }, nodes)).size).toBe(0);
  });

  it('finds the nearest app root, even under a folder named app or pages', async () => {
    const files = { 'apps/app/package.json': NEXT_PKG, 'apps/app/pages/legacy.tsx': page, 'apps/app/app/page.tsx': 'export async function generateMetadata() {}\nexport default function Home() {}\n' };
    const roots = await rootsOf(files, [fn('apps/app/pages/legacy.tsx', 'getServerSideProps'), fn('apps/app/app/page.tsx', 'generateMetadata'), fn('apps/app/app/page.tsx', 'Home')]);
    expect(roots.size).toBe(3);
  });

  it('accepts an empty next.config file, per app root', async () => {
    const roots = await rootsOf({ 'apps/web/next.config.mjs': '', 'apps/web/pages/u.tsx': page, 'apps/other/pages/u.tsx': page },
      [fn('apps/web/pages/u.tsx', 'getServerSideProps'), fn('apps/other/pages/u.tsx', 'getServerSideProps')]);
    expect([...roots.keys()]).toEqual(['apps/web/pages/u.tsx::getServerSideProps']);
  });

  it('reads pageExtensions from next.config', async () => {
    const files = { 'next.config.js': "module.exports = { pageExtensions: ['page.tsx'] };\n", 'pages/util.tsx': page, 'pages/home.page.tsx': page };
    const roots = await rootsOf(files, [fn('pages/util.tsx', 'getServerSideProps'), fn('pages/home.page.tsx', 'getServerSideProps')]);
    expect([...roots.keys()]).toEqual(['pages/home.page.tsx::getServerSideProps']);
  });

  it('ignores src/pages when the root has a pages folder', async () => {
    const roots = await rootsOf({ 'package.json': NEXT_PKG, 'pages/a.tsx': page, 'src/pages/b.tsx': page },
      [fn('pages/a.tsx', 'getServerSideProps'), fn('src/pages/b.tsx', 'getServerSideProps')]);
    expect([...roots.keys()]).toEqual(['pages/a.tsx::getServerSideProps']);
  });

  it('does not root a function that is not exported, or exported only in a comment or string', async () => {
    const text = "// export function getStaticProps() {}\nconst s = 'export function getStaticPaths() {}';\nfunction getStaticProps() {}\nfunction getStaticPaths() {}\n";
    expect((await rootsOf({ 'package.json': NEXT_PKG, 'pages/x.tsx': text }, [fn('pages/x.tsx', 'getStaticProps'), fn('pages/x.tsx', 'getStaticPaths')])).size).toBe(0);
  });

  it('does not root a nested function that shares an exported name', async () => {
    const text = 'export async function getStaticPaths() {}\nfunction outer() { function getStaticPaths() {} }\n';
    const nodes = [fn('pages/n.tsx', 'getStaticPaths'), fn('pages/n.tsx', 'getStaticPaths', { id: 'pages/n.tsx::outer/getStaticPaths' })];
    expect([...(await rootsOf({ 'package.json': NEXT_PKG, 'pages/n.tsx': text }, nodes)).keys()]).toEqual(['pages/n.tsx::getStaticPaths']);
  });

  it('roots the local binding of `export { a as GET }`, not a local named GET', async () => {
    const text = 'function GET() {}\nasync function handler() {}\nexport { handler as GET, handler as POST };\n';
    const roots = await rootsOf({ 'package.json': NEXT_PKG, 'app/api/route.ts': text }, [fn('app/api/route.ts', 'GET'), fn('app/api/route.ts', 'handler')]);
    expect([...roots.keys()]).toEqual(['app/api/route.ts::handler']);
    expect(roots.get('app/api/route.ts::handler')).toContain('exported as `GET`');
  });

  it('roots a name exported in a list, a default export by name, and one passed to the default export', async () => {
    const text = 'async function load() {}\nfunction Page() {}\nfunction Inner() {}\nexport { load as getStaticProps };\nexport default withAuth(memo(Inner));\n';
    const roots = await rootsOf({ 'package.json': NEXT_PKG, 'pages/x.tsx': text, 'pages/y.tsx': 'function Page() {}\nexport default Page;\n' },
      [fn('pages/x.tsx', 'load'), fn('pages/x.tsx', 'Inner'), fn('pages/x.tsx', 'Page'), fn('pages/y.tsx', 'Page')]);
    expect([...roots.keys()].sort()).toEqual(['pages/x.tsx::Inner', 'pages/x.tsx::load', 'pages/y.tsx::Page']);
  });

  it('roots route methods and segment exports, but not a route default export, a private folder, or a method', async () => {
    const route = 'export async function GET() {}\nexport function helper() {}\nexport default function X() {}\n';
    const pageApp = 'export async function generateMetadata() {}\nexport default function Page() {}\n';
    const nodes = [fn('app/api/route.ts', 'GET'), fn('app/api/route.ts', 'helper'), fn('app/api/route.ts', 'X'), fn('app/page.tsx', 'generateMetadata'), fn('app/page.tsx', 'Page'),
      fn('app/page.tsx', 'render', { className: 'Page' }), fn('app/_lib/page.tsx', 'Page'), fn('app/loading.tsx', 'generateMetadata')];
    const roots = await rootsOf({ 'next.config.js': 'module.exports = {}', 'app/api/route.ts': route, 'app/page.tsx': pageApp, 'app/_lib/page.tsx': pageApp, 'app/loading.tsx': pageApp }, nodes);
    expect([...roots.keys()].sort()).toEqual(['app/api/route.ts::GET', 'app/page.tsx::Page', 'app/page.tsx::generateMetadata']);
  });

  it('roots Next 16 proxy, client instrumentation, and reportWebVitals in _app', async () => {
    const files = { 'package.json': NEXT_PKG, 'proxy.ts': 'export function proxy() {}\n', 'instrumentation-client.ts': 'export function onRouterTransitionStart() {}\n', 'pages/_app.tsx': 'export function reportWebVitals() {}\nexport default function App() {}\n' };
    const roots = await rootsOf(files, [fn('proxy.ts', 'proxy'), fn('instrumentation-client.ts', 'onRouterTransitionStart'), fn('pages/_app.tsx', 'reportWebVitals'), fn('pages/_app.tsx', 'App')]);
    expect(roots.size).toBe(4);
  });

  it('still roots exports after a backtick in JSX text, which the mask reads as an open template', async () => {
    const text = 'export default function P() {\n  return <p>a `tick here</p>;\n}\nexport async function generateStaticParams() { return []; }\n';
    const roots = await rootsOf({ 'package.json': NEXT_PKG, 'app/x/page.tsx': text }, [fn('app/x/page.tsx', 'P'), fn('app/x/page.tsx', 'generateStaticParams')]);
    expect(roots.size).toBe(2);
  });

  it('reads a default export wrapped across lines, and the handler an exported const names', async () => {
    const page = "function MultiLinePage() {}\nexport default withAuth(\n  MultiLinePage,\n  { role: 'admin' },\n);\n";
    const route = 'async function handler() {}\nasync function other() {}\nexport const GET = handler;\nexport const POST = wrap(other);\n';
    const roots = await rootsOf({ 'package.json': NEXT_PKG, 'app/ml/page.tsx': page, 'app/api/route.ts': route },
      [fn('app/ml/page.tsx', 'MultiLinePage'), fn('app/api/route.ts', 'handler'), fn('app/api/route.ts', 'other')]);
    expect(roots.size).toBe(3);
  });

  it('roots useMDXComponents in mdx-components', async () => {
    const roots = await rootsOf({ 'package.json': NEXT_PKG, 'mdx-components.tsx': 'export function useMDXComponents(c) { return c; }\n' }, [fn('mdx-components.tsx', 'useMDXComponents')]);
    expect(roots.size).toBe(1);
  });

  it.each([
    ['a long blank run after `function`', `export default function ${' '.repeat(300_000)}() {}`],
    ['many unclosed export lists', 'export { a\n'.repeat(60_000)],
    ['a long blank run after `export const x =`', `export const x =${' '.repeat(300_000)}`],
  ])('reads exports in linear time: %s', async (_label, text) => {
    const started = performance.now();
    await rootsOf({ 'package.json': NEXT_PKG, 'pages/r.tsx': text }, [fn('pages/r.tsx', 'getStaticProps')]);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('reads nothing for a node whose path matches no convention', async () => {
    const seen: string[] = [];
    await nextConventionRoots([fn('src/lib/a.ts', 'getStaticProps')], async p => { seen.push(p); return ''; }, async p => { seen.push(p); return null; });
    expect(seen).toEqual([]);
  });

  it('reads each file once, however many functions it holds', async () => {
    const body = Array.from({ length: 3000 }, (_, i) => `export function f${i}() {}`).join('\n');
    let reads = 0;
    const { stat } = fakeRepo({ 'package.json': NEXT_PKG, 'pages/big.tsx': body });
    const started = performance.now();
    await nextConventionRoots(Array.from({ length: 3000 }, (_, i) => fn('pages/big.tsx', `f${i}`)), async p => { if (p === 'pages/big.tsx') reads++; return p === 'package.json' ? NEXT_PKG : body; }, stat);
    expect(reads).toBe(1);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
