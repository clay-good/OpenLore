/**
 * Which changed files each verify_change check covers (change: make-stop-quiet-and-fast, task 1.4).
 *
 * `checksIncomplete` exists so a caller never reads a check's silence as a clean result. But a
 * check named on a diff it could never have had anything to say about is noise, not honesty: a
 * one-line change to a Markdown file does not make `public_surface` an open question, because the
 * surface has no public surface to read there. The stop line is read by a person every turn, so a
 * check is named only when the diff holds a file it covers.
 *
 * Each predicate MUST be a superset of the files its check can report on: a check wrongly judged
 * out of scope has its failure hidden AND is allowed to prove its own old finding fixed. A file the
 * check could read but did not is a different disclosure (`notAssessedFiles`), which is unchanged.
 *
 * This module imports NO check module. The hook's fail-open contract is that a check module is
 * never in its static graph (`hook-fail-open.test.ts`: "no check module loads"), and the hook reads
 * this table on every stop. So the few patterns a check owns are restated here, and
 * `check-coverage.test.ts` holds them to the owners': it imports `checkConfigKind`,
 * `isDockerfilePath` and the edge delta's own import patterns and fails when this table is narrower.
 * It also fails when the receipt names a check this table does not.
 */

import { basename, extname } from 'node:path';
import { detectLanguage, isDockerfilePath } from '../../analyzer/language-detection.js';

/**
 * Languages the canonical map names that are infrastructure descriptors, not program code: a
 * declaration no export, call or layer rule is read from. `structural_diff` is NOT in this set: it
 * keeps every file `detectLanguage` names, Terraform and Bicep included.
 */
const INFRA_LANGUAGES = new Set(['terraform', 'bicep', 'hcl']);

/** A changed path the extractors know a language for, whatever kind of language it is. */
function isKnownLanguage(path: string): boolean {
  return detectLanguage(path).toLowerCase() !== 'unknown';
}

/**
 * A changed path whose imports the edge delta reads. These are the delta's own two patterns
 * (`diff-structure-checks.ts`, `FILE_RESOLVED` and `PACKAGE_RESOLVED`), restated because this
 * module may not import a check module; the test holds them to the originals.
 */
function hasImports(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?|py|pyw|java)$/i.test(path)
    || /\.(?:go|rs|cs|rb|php|swift|scala|kts?|dart|ex|exs|hs|ml|fs|c|cc|cpp|h|hpp)$/i.test(path);
}

/**
 * A test-runner, lint, coverage or CI config a check could be relaxed in. A superset of
 * `checkConfigKind` (`check-weakening.ts`), restated for the same reason as {@link hasImports}.
 */
function isCheckConfig(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  const name = p.split('/').pop() ?? '';
  return /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) || /(^|\/)\.gitlab-ci\.ya?ml$/.test(p)
    || /^\.(?:eslint|stylelint)ignore$/.test(name)
    || /^(?:\.eslintrc(?:\.\w+)?|eslint\.config\.[cm]?[jt]s|\.golangci\.ya?ml|\.?ruff\.toml|\.flake8|\.pylintrc|pylintrc|mypy\.ini|biome\.jsonc?)$/.test(name)
    || /^(?:\.nycrc(?:\.\w+)?|\.c8rc(?:\.\w+)?|\.coveragerc|\.?codecov\.ya?ml)$/.test(name)
    || /^(?:(?:vitest|jest|vite|playwright|karma|cypress)\.config\.[cm]?[jt]s|karma\.conf\.[cm]?[jt]s|jest\.config\.json|\.mocharc(?:\.\w+)?|pytest\.ini|package\.json)$/.test(name)
    || /^(?:pyproject\.toml|setup\.cfg|tox\.ini|tsconfig(?:\.\w+)?\.json)$/.test(name)
    || /(^|\/)\.openlore\/config\.json$/.test(p);
}

/** A changed path is code when the canonical language map names a programming language for it. */
function isCode(path: string): boolean {
  const language = detectLanguage(path).toLowerCase();
  return language !== 'unknown' && !INFRA_LANGUAGES.has(language);
}

/** Infrastructure-as-code and deployment descriptors: where an env key is set. */
function isInfra(path: string): boolean {
  const name = basename(path).toLowerCase();
  const ext = extname(path).toLowerCase();
  return ['.tf', '.tfvars', '.tofu', '.bicep', '.yml', '.yaml', '.env', '.toml', '.ini', '.cfg', '.json'].includes(ext)
    || isDockerfilePath(path) || /^dockerfile/.test(name) || name === 'procfile' || /^docker-compose/.test(name);
}

/** A contract or schema source: an OpenAPI/AsyncAPI document, a proto, a GraphQL schema. */
function isContractSource(path: string): boolean {
  const name = basename(path).toLowerCase();
  // A dot-file has no extension, so the name is tested too (`.graphqlconfig`).
  const ext = extname(path).toLowerCase() || name;
  return ['.proto', '.graphql', '.graphqls', '.gql', '.graphqlconfig'].includes(ext)
    || ['.yml', '.yaml', '.json'].includes(ext);
}

/**
 * Per check, whether a changed path is one it covers. A check absent from the table covers every
 * changed path (the conservative default: a new check is named until it says otherwise).
 */
const COVERS: Record<string, (path: string) => boolean> = {
  // Removed and re-signed declarations: every language the extractors know, infrastructure
  // included — `structural-diff.ts` keeps any path `detectLanguage` names.
  structural_diff: isKnownLanguage,
  public_surface: isCode,
  phantom_references: (p) => isCode(p) || /(^|\/)(package|package-lock|pnpm-lock|yarn)\.(json|yaml|lock)$|requirements.*\.txt$|(^|\/)(pyproject|Cargo)\.toml$|(^|\/)go\.(mod|sum)$/.test(p),
  // An import edge: any language whose imports the delta resolves, which is every language the
  // map names, not only the ones this module calls "code".
  architecture: (p) => isKnownLanguage(p) || hasImports(p),
  import_cycles: (p) => isKnownLanguage(p) || hasImports(p),
  test_evidence: isCode,
  contract_payload: isCode,
  service_contract: (p) => isCode(p) || isContractSource(p),
  // `env-declaration-scan.ts` reads code, infrastructure, Dockerfiles and any JSON.
  env_declarations: (p) => isCode(p) || isInfra(p),
  // The datastore check reads code, model files and raw SQL migrations.
  datastore_access: (p) => isKnownLanguage(p) || /\.(?:sql|prisma)$/i.test(p),
  // A weakened check lives in a test, in a suppression in code, or in a check config — and which
  // files are check configs is `checkConfigKind`'s own answer, not a second list.
  check_weakening: (p) => isCode(p) || isInfra(p) || isCheckConfig(p),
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

/**
 * The receipt item that states how much of the diff is proven behavior-neutral (change:
 * add-behavior-neutral-change-verdict). It is a proven fact about the change, not a finding and not
 * a limit of the run: it carries no action, and the stop line states it once. Named here because
 * the hook may import no check module.
 */
export const PROVEN_NEUTRAL_CHECK = 'proven_neutral';
