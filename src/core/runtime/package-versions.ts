import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { readFileConfined } from '../../utils/path-confinement.js';

const packageRequire = createRequire(import.meta.url);
export const OPENLORE_PACKAGE_VERSION = (packageRequire('../../../package.json') as { version: string }).version;

/** Resolve the OpenSpec CLI package visible to the analyzed project or OpenLore itself. */
export async function detectOpenSpecPackageVersion(rootPath: string): Promise<string> {
  const resolvers = [createRequire(join(resolve(rootPath), 'package.json')), packageRequire];
  for (const resolver of resolvers) {
    for (const name of ['@fission-ai/openspec', 'openspec']) {
      try {
        const entry = resolver.resolve(name);
        const packagePath = join(dirname(dirname(entry)), 'package.json');
        // This path belongs to an untrusted repository. Never require() it: Node
        // can fall back to package.json.js or package.json/index.js and execute it.
        const parsed: unknown = JSON.parse(await readFileConfined(dirname(packagePath), packagePath, 1024 * 1024));
        if (parsed && typeof parsed === 'object' && 'version' in parsed
          && typeof parsed.version === 'string' && parsed.version.length > 0) return parsed.version;
      } catch {
        // Try the next package/resolution scope.
      }
    }
  }
  return 'unknown';
}
