/**
 * The watcher's log-template lane (change: add-log-anchor-conclusions): a changed file's templates
 * are spliced into `log-templates.json` as the full build would write them; a deleted file's go.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpWatcher } from './mcp-watcher.js';
import { ARTIFACT_LOG_TEMPLATES } from '../../constants.js';
import { CallGraphBuilder } from '../analyzer/call-graph.js';
import { buildLogTemplateReport, type LogTemplateReport } from '../analyzer/log-template-extractor.js';

function watcherIn(): { watcher: McpWatcher; outputPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'wlt-'));
  const outputPath = join(root, '.openlore', 'analysis');
  mkdirSync(outputPath, { recursive: true });
  return { watcher: new McpWatcher({ rootPath: root, outputPath }), outputPath };
}
const splice = (w: McpWatcher, changed: Array<{ rel: string; content: string }>, deleted: string[] = []) =>
  (w as unknown as { updateLogTemplates(c: typeof changed, d?: string[]): Promise<void> }).updateLogTemplates(changed, deleted);
const read = (outputPath: string): LogTemplateReport => JSON.parse(readFileSync(join(outputPath, ARTIFACT_LOG_TEMPLATES), 'utf-8'));

const A = 'export function a(id: string) {\n  logger.error(`order ${id} rejected by gateway`);\n}\n';
const B = 'export function b(id: string) {\n  throw new Error(`invoice ${id} could not be sent`);\n}\n';

describe('watcher log-template lane', () => {
  it('a changed file is spliced as a full build writes it; a deleted file is dropped', async () => {
    const { watcher, outputPath } = watcherIn();
    const files = [{ path: 'src/a.ts', content: A, language: 'TypeScript' }];
    const built = await new CallGraphBuilder().build(files);
    writeFileSync(join(outputPath, ARTIFACT_LOG_TEMPLATES), JSON.stringify(buildLogTemplateReport(built.logTemplatesByFile, built.logTemplateFilesScanned)));

    await splice(watcher, [{ rel: 'src/b.ts', content: B }]);
    const full = await new CallGraphBuilder().build([...files, { path: 'src/b.ts', content: B, language: 'TypeScript' }]);
    const expected = buildLogTemplateReport(full.logTemplatesByFile, built.logTemplateFilesScanned);
    expect(read(outputPath)).toEqual(JSON.parse(JSON.stringify(expected)));

    // A save of the same text does not rewrite the index. Any edit does: the entry is bound to the
    // file's hash, so even a comment changes it.
    // bigint: a number loses an NTFS file id's low bits, so two new files could compare equal.
    const { statSync } = await import('node:fs');
    const before = statSync(join(outputPath, ARTIFACT_LOG_TEMPLATES), { bigint: true }).ino;
    await splice(watcher, [{ rel: 'src/b.ts', content: B }]);
    expect(statSync(join(outputPath, ARTIFACT_LOG_TEMPLATES), { bigint: true }).ino, 'unchanged entry: no atomic rewrite').toBe(before);
    await splice(watcher, [{ rel: 'src/b.ts', content: B + '\n// a comment\n' }]);
    expect(statSync(join(outputPath, ARTIFACT_LOG_TEMPLATES), { bigint: true }).ino, 'changed entry: rewritten').not.toBe(before);

    await splice(watcher, [], ['src/a.ts']);
    expect(read(outputPath).files.map(f => f.file)).toEqual(['src/b.ts']);
  });

  it('without an index from analyze, nothing is created', async () => {
    const { watcher, outputPath } = watcherIn();
    await splice(watcher, [{ rel: 'src/b.ts', content: B }]);
    expect(existsSync(join(outputPath, ARTIFACT_LOG_TEMPLATES))).toBe(false);
  });
});
