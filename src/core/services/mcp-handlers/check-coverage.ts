/**
 * Which changed files each verify_change check covers (change: make-stop-quiet-and-fast, task 1.4).
 *
 * `checksIncomplete` exists so a caller never reads a check's silence as a clean result. But a
 * check named on a diff it could never have had anything to say about is noise, not honesty: a
 * one-line change to a Markdown file does not make `public_surface` an open question, because the
 * surface has no public surface to read there. The stop line is read by a person every turn, so a
 * check is named only when the diff holds a file it covers.
 *
 * Each predicate is deliberately WIDER than the check's own language table: it answers "could this
 * check have found something here?", not "did it read this file?". A file the check could read but
 * did not is a different disclosure (`notAssessedFiles`), which is unchanged.
 */

import { basename, extname } from 'node:path';
import { detectLanguage } from '../../analyzer/signature-extractor.js';

/**
 * Languages the canonical map names that are infrastructure descriptors, not program code: a
 * declaration no export, call, cycle or layer rule is read from.
 */
const INFRA_LANGUAGES = new Set(['terraform', 'bicep', 'hcl']);

/** A changed path is code when the canonical language map names a programming language for it. */
function isCode(path: string): boolean {
  const language = detectLanguage(path).toLowerCase();
  return language !== 'unknown' && !INFRA_LANGUAGES.has(language);
}

/** Infrastructure-as-code and deployment descriptors: where an env key is set. */
function isInfra(path: string): boolean {
  const name = basename(path).toLowerCase();
  const ext = extname(path).toLowerCase();
  return ['.tf', '.tfvars', '.bicep', '.yml', '.yaml', '.env', '.toml', '.ini', '.cfg'].includes(ext)
    || /^dockerfile/.test(name) || name === 'procfile' || /^docker-compose/.test(name);
}

/** A contract or schema source: an OpenAPI/AsyncAPI document, a proto, a GraphQL schema. */
function isContractSource(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return ['.proto', '.graphql', '.graphqls', '.gql'].includes(ext)
    || ['.yml', '.yaml', '.json'].includes(ext);
}

/**
 * Per check, whether a changed path is one it covers. A check absent from the table covers every
 * changed path (the conservative default: a new check is named until it says otherwise).
 */
const COVERS: Record<string, (path: string) => boolean> = {
  // Structure, exports, calls, cycles, layering, tests reaching a symbol: code only.
  structural_diff: isCode,
  public_surface: isCode,
  phantom_references: (p) => isCode(p) || /(^|\/)(package|package-lock|pnpm-lock|yarn)\.(json|yaml|lock)$|requirements.*\.txt$|(^|\/)(pyproject|Cargo)\.toml$|(^|\/)go\.(mod|sum)$/.test(p),
  architecture: isCode,
  import_cycles: isCode,
  test_evidence: isCode,
  contract_payload: isCode,
  service_contract: (p) => isCode(p) || isContractSource(p),
  env_declarations: (p) => isCode(p) || isInfra(p),
  // A weakened check lives in a test or a check config; a suppression lives in code.
  check_weakening: (p) => isCode(p) || isInfra(p) || /(^|\/)\.?(eslintrc|eslint\.config|tsconfig|ruff|mypy|pytest|setup\.cfg)/.test(p),
  // A requirement is linked to code, so only a code change can drift it; a spec edit counts too.
  check_spec_drift: (p) => isCode(p) || /\.(md|markdown)$/i.test(p),
  // A generated file or a lockfile can be any kind of file; a credential can appear in any file.
  generated_file_guard: () => true,
  secret_added: () => true,
};

/**
 * Whether `check` could have found something in this diff. True when the table has no entry for
 * the check, or when some changed path is one it covers. An empty diff covers nothing.
 */
export function checkCoversDiff(check: string, changedPaths: Iterable<string>): boolean {
  const covers = COVERS[check];
  if (!covers) return true;
  for (const p of changedPaths) if (covers(p)) return true;
  return false;
}

/** The checks the coverage table knows, for the guard that keeps it in step with the receipt. */
export const COVERED_CHECKS: readonly string[] = Object.keys(COVERS).sort();
