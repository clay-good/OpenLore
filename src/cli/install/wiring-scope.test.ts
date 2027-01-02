import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assessWiring } from './wiring-scope.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
it.each([
  ['.gemini/settings.json', '{\n// Gemini settings\n"mcpServers":{"openlore":{"command":"node"}}}'],
  ['.codex/config.toml', '# >>> openlore managed mcp server\n[mcp_servers.openlore]\ncommand = "node"\n'],
  ['.pi/agent/extensions/openlore.js', '// openlore-managed\nexport {default} from "openlore";'],
])('recognizes user-scope %s without any Claude files', async (path, content) => {
  const root = await mkdtemp(join(tmpdir(), 'openlore-scope-')); roots.push(root);
  const repo = join(root, 'repo'); const home = join(root, 'home');
  await mkdir(repo); await mkdir(join(home, path, '..'), { recursive: true });
  await writeFile(join(home, path), content);
  expect((await assessWiring(repo, home, null)).scope).toBe('user + repo');
});
