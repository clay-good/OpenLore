/**
 * openlore digest command
 *
 * Generates a plain-English summary of all OpenSpec specs for human review.
 * Source spec files are never modified.
 */

import { Command } from 'commander';
import { logger } from '../../utils/logger.js';
import { parseList } from '../../utils/command-helpers.js';
import { generateDigest, renderDigestMarkdown } from '../../core/digest/digest-generator.js';
import { configuredSpecRoot, specRootPath } from '../../core/services/mcp-handlers/spec-paths.js';
import { confinedWriteFile, operatorFileWriteRoot, safeJoin } from '../../utils/path-confinement.js';

export const digestCommand = new Command('digest')
  .description('Generate a plain-English digest of your specs for human review')
  .option(
    '--domains <list>',
    'Only include specific domains (comma-separated)',
    parseList
  )
  .option(
    '--output <path>',
    'Write digest to a file instead of printing to stdout'
  )
  .option(
    '--save',
    'Write digest.md to the spec root (openspecPath, default openspec/)',
    false
  )
  .addHelpText(
    'after',
    `
Examples:
  $ openlore digest                        Print digest to stdout
  $ openlore digest --save                 Write digest.md to the spec root
  $ openlore digest --output review.md     Write to a custom path
  $ openlore digest --domains auth,payment Only show selected domains
`
  )
  .action(async function (options: {
    domains?: string[];
    output?: string;
    save?: boolean;
  }) {
    const rootPath = process.cwd();

    try {
      // Specs are read from, and --save writes to, this project's spec root (`openspecPath`).
      const specRoot = await configuredSpecRoot(rootPath, { readOnly: true });
      const result = await generateDigest({
        rootPath,
        domains: options.domains,
        openspecDir: specRoot.relative,
      });

      if (result.domains.length === 0) {
        logger.error('No OpenSpec spec files found. "openlore digest" reads OpenSpec-format specs only; there is nothing to digest.');
        process.exitCode = 1;
        return;
      }

      const markdown = renderDigestMarkdown(result);

      // Determine output target
      const outputPath = options.output
        ? options.output
        : options.save
          // A write, so confined: a spec root symlinked out of the project is refused.
          ? safeJoin(rootPath, specRootPath(specRoot.relative, 'digest.md'))
          : null;

      if (outputPath) {
        await confinedWriteFile(operatorFileWriteRoot(rootPath, outputPath), outputPath, markdown);
        logger.success(`Digest written to ${outputPath}`);
        logger.info('Domains', result.domains.length);
        logger.info('Requirements', result.totalRequirements);
        logger.info('Scenarios', result.totalScenarios);
      } else {
        // Print to stdout
        console.log(markdown);
      }
    } catch (error) {
      logger.error((error as Error).message);
      process.exitCode = 1;
    }
  });
