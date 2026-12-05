import { describe, expect, it } from 'vitest';
import type { FunctionNode } from '../../analyzer/call-graph-types.js';
import { nextConventionFor, nextConventionRoots } from './framework-conventions.js';

const fn = (filePath: string, name: string, extra: Partial<FunctionNode> = {}): FunctionNode => ({
  id: `${filePath}::${name}`, name, filePath, isAsync: false, language: 'TypeScript', startIndex: 0, endIndex: 1, fanIn: 0, fanOut: 0, ...extra,
});
const reader = (files: Record<string, string>) => async (p: string) => files[p] ?? '';
const NEXT_PKG = JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } });

describe('nextConventionFor', () => {
  it.each([
    ['pages/users/[id].tsx', '', 'getServerSideProps'],
    ['src/pages/index.tsx', '', 'getStaticProps'],
    ['apps/web/src/pages/blog/[slug].tsx', 'apps/web/', 'getStaticPaths'],
    ['app/dashboard/page.tsx', '', 'generateMetadata'],
    ['src/app/(shop)/[id]/layout.tsx', '', 'generateStaticParams'],
    ['app/api/users/route.ts', '', 'POST'],
    ['middleware.ts', '', 'middleware'],
    ['src/instrumentation.ts', '', 'register'],
  ])('reads %s as a Next.js file rooted at "%s" that calls %s', (path, root, name) => {
    const c = nextConventionFor(path)!;
    expect(c.appRoot).toBe(root);
    expect(c.names.has(name)).toBe(true);
  });

  it.each([
    'app/components/Button.tsx', // not a segment file
    'app/dashboard/page.css',
    'lib/pages.ts',
    'app/api/users/route.py',
  ])('reads %s as no Next.js file', path => {
    expect(nextConventionFor(path)).toBeNull();
  });

  it('does not call a route file default export or a page GET export', () => {
    expect(nextConventionFor('app/api/route.ts')!.callsDefault).toBe(false);
    expect(nextConventionFor('pages/index.tsx')!.names.has('GET')).toBe(false);
  });
});

describe('nextConventionRoots', () => {
  const page = "import type { GetServerSideProps } from 'next';\nexport const getServerSideProps: GetServerSideProps = async () => ({ props: {} });\nfunction helper() {}\nexport default function UserPage() { return null; }\n";

  it('roots the functions Next.js calls in a Next.js app', async () => {
    const nodes = [fn('pages/u.tsx', 'getServerSideProps'), fn('pages/u.tsx', 'UserPage'), fn('pages/u.tsx', 'helper')];
    const roots = await nextConventionRoots(nodes, reader({ 'package.json': NEXT_PKG, 'pages/u.tsx': page }));
    expect(roots.get('pages/u.tsx::getServerSideProps')).toContain('Next.js calls the `getServerSideProps` export of a Next.js page');
    expect(roots.get('pages/u.tsx::UserPage')).toContain('default export of a Next.js page');
    expect(roots.has('pages/u.tsx::helper')).toBe(false);
  });

  it('roots nothing outside a Next.js app', async () => {
    const nodes = [fn('pages/u.tsx', 'getServerSideProps')];
    expect((await nextConventionRoots(nodes, reader({ 'package.json': '{"dependencies":{"react":"19"}}', 'pages/u.tsx': page }))).size).toBe(0);
    expect((await nextConventionRoots(nodes, reader({ 'package.json': 'not json', 'pages/u.tsx': page }))).size).toBe(0);
  });

  it('accepts a next.config file as proof of a Next.js app, per app root', async () => {
    const nodes = [fn('apps/web/pages/u.tsx', 'getServerSideProps'), fn('apps/other/pages/u.tsx', 'getServerSideProps')];
    const roots = await nextConventionRoots(nodes, reader({ 'apps/web/next.config.mjs': 'export default {}', 'apps/web/pages/u.tsx': page, 'apps/other/pages/u.tsx': page }));
    expect([...roots.keys()]).toEqual(['apps/web/pages/u.tsx::getServerSideProps']);
  });

  it('does not root a function that is not exported, or exported only in a comment or string', async () => {
    const text = "// export function getStaticProps() {}\nconst s = 'export function getStaticPaths() {}';\nfunction getStaticProps() {}\nfunction getStaticPaths() {}\n";
    const nodes = [fn('pages/x.tsx', 'getStaticProps'), fn('pages/x.tsx', 'getStaticPaths')];
    expect((await nextConventionRoots(nodes, reader({ 'package.json': NEXT_PKG, 'pages/x.tsx': text }))).size).toBe(0);
  });

  it('roots a name exported in a list, and a default export by name', async () => {
    const text = 'async function load() {}\nfunction Page() {}\nexport { load as getStaticProps };\nexport default Page;\n';
    const nodes = [fn('pages/x.tsx', 'getStaticProps'), fn('pages/x.tsx', 'Page')];
    const roots = await nextConventionRoots(nodes, reader({ 'package.json': NEXT_PKG, 'pages/x.tsx': text }));
    expect(roots.has('pages/x.tsx::getStaticProps')).toBe(true);
    expect(roots.has('pages/x.tsx::Page')).toBe(true);
  });

  it('roots route methods and app exports, but not a route default export or a method', async () => {
    const route = 'export async function GET() {}\nexport function helper() {}\nexport default function X() {}\n';
    const pageApp = 'export async function generateMetadata() {}\nexport default function Page() {}\n';
    const nodes = [fn('app/api/route.ts', 'GET'), fn('app/api/route.ts', 'helper'), fn('app/api/route.ts', 'X'), fn('app/page.tsx', 'generateMetadata'), fn('app/page.tsx', 'Page'), fn('app/page.tsx', 'render', { className: 'Page' })];
    const roots = await nextConventionRoots(nodes, reader({ 'next.config.js': 'module.exports = {}', 'app/api/route.ts': route, 'app/page.tsx': pageApp }));
    expect([...roots.keys()].sort()).toEqual(['app/api/route.ts::GET', 'app/page.tsx::Page', 'app/page.tsx::generateMetadata']);
  });

  it('reads nothing for a node whose path matches no convention', async () => {
    const seen: string[] = [];
    await nextConventionRoots([fn('src/lib/a.ts', 'getStaticProps')], async p => { seen.push(p); return ''; });
    expect(seen).toEqual([]);
  });
});
