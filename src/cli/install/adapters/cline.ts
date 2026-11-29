/**
 * cline adapter — appends the OpenLore instruction block to `.clinerules`.
 */

import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { applyMarkdownBlock, uninstallMarkdownBlock, hasManagedBlock } from './markdown-block.js';
import type { Adapter, ApplyContext } from './types.js';

const FILE_NAME = '.clinerules';
/** Cline's folder form: `.clinerules/` holds one rules file per topic (`analyze --ai-configs` makes it). */
const FOLDER_FILE_NAME = '.clinerules/openlore.md';

/** The rules file for `root`: `.clinerules/openlore.md` when `.clinerules` is a directory. */
function rulesFile(root: string): string {
  try { return lstatSync(join(root, FILE_NAME)).isDirectory() ? FOLDER_FILE_NAME : FILE_NAME; } catch { return FILE_NAME; }
}

export const clineAdapter: Adapter = {
  name: 'cline',
  // OpenLore registers no MCP server here: the block names the CLI.
  registersMcp: false,
  isConnected: (root) => hasManagedBlock(root, rulesFile(root)),
  async apply(ctx: ApplyContext) {
    return applyMarkdownBlock(ctx, {
      fileName: rulesFile(ctx.root),
      createIfMissing: true,
      blockBody: ctx.instructionTemplate,
    });
  },
  async uninstall(ctx: ApplyContext) {
    return uninstallMarkdownBlock(ctx, rulesFile(ctx.root), true);
  },
};
