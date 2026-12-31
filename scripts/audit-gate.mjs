#!/usr/bin/env node
/**
 * Dependency audit gate.
 *
 * Wraps `npm audit` so CI can keep gating the FULL tree (prod + dev) at every
 * severity while carrying an explicit, self-expiring exception list. Plain
 * `npm audit --audit-level=high` has no way to say "this one advisory has no
 * reachable fix", so the alternative would be to drop the gate to prod-only
 * and stop catching dev-chain advisories entirely.
 *
 * An entry here is a claim that the advisory has no fix we can apply, not that
 * it does not matter. If an allowlisted advisory disappears from the tree the
 * gate FAILS, so a stale exception cannot outlive its cause.
 *
 * Every lockfile in the repo is audited, not just the root one. `plugin/runtime` has its
 * own tree (it pins the published `openlore` tarball), so a root-only audit leaves it
 * ungated — which is how a batch of high `tar` advisories accumulated there unseen.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Each independent lockfile in the repo. A tree left off this list is a tree nothing gates, so
 * audit-gate.test.ts fails when a tracked `package-lock.json` has no entry here.
 */
const TREES = [
  { label: 'root', dir: repoRoot },
  { label: 'plugin/runtime', dir: join(repoRoot, 'plugin', 'runtime') },
  { label: 'bench/container', dir: join(repoRoot, 'bench', 'container') },
];

/** Advisories with no applicable fix. Each needs a reason and a clearing condition. */
const ALLOWLIST = {};

const GATED = new Set(['info', 'low', 'moderate', 'high', 'critical']);

function runAudit(dir) {
  try {
    // Exits non-zero whenever anything is found; the JSON on stdout is what matters.
    return execFileSync('npm', ['audit', '--json'], {
      cwd: dir,
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    if (err.stdout) return err.stdout;
    throw err;
  }
}

/**
 * Fail CLOSED when the audit did not actually run.
 *
 * `npm audit` exits non-zero both when it finds advisories AND when it cannot run at
 * all (no lockfile, registry unreachable, an output-shape change). Those look alike
 * from the outside, so the report has to be validated rather than trusted: a missing
 * `vulnerabilities` map would otherwise read as "nothing found" and the gate would
 * report OK without having checked anything.
 */
function parseReport(raw, label) {
  const where = ` (${label})`;
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    fatal(`npm audit did not return JSON.${where}`, raw.slice(0, 400));
  }
  if (report.error) {
    fatal(
      `npm audit could not run: ${report.error.code ?? 'unknown error'}.${where}`,
      report.error.summary ?? report.error.detail ?? ''
    );
  }
  // Both keys are present on every successful `npm audit --json`, including a clean
  // tree (where `vulnerabilities` is an empty object). Absence means "did not run".
  if (typeof report.vulnerabilities !== 'object' || report.vulnerabilities === null) {
    fatal(`npm audit returned no \`vulnerabilities\` map — treating as "did not run".${where}`);
  }
  if (typeof report.metadata !== 'object' || report.metadata === null) {
    fatal(`npm audit returned no \`metadata\` block — treating as "did not run".${where}`);
  }
  return report;
}

function fatal(message, detail = '') {
  console.error(`✖ ${message}`);
  if (detail) console.error(`  ${String(detail).trim().split('\n').join('\n  ')}`);
  console.error(
    '\naudit-gate: FAILED (could not verify the dependency tree).\n' +
      'This is deliberate — a gate that cannot run must not report success. ' +
      'Fix the underlying npm error and re-run.'
  );
  process.exit(1);
}

// Collect root advisories: a `via` entry that is an object is an advisory itself,
// whereas a string entry only names a dependent that inherits one.
const found = new Map(); // ghsaId -> { package, severity, title, trees: Set<label> }
const malformed = [];

for (const { label, dir } of TREES) {
  const report = parseReport(runAudit(dir), label);
  const vulnerabilities = report.vulnerabilities;
  const severityCounts = report.metadata.vulnerabilities;

  if (typeof severityCounts !== 'object' || severityCounts === null) {
    fatal(`npm audit returned no \`metadata.vulnerabilities\` counts — treating as "did not run". (${label})`);
  }
  for (const severity of GATED) {
    if (!Number.isSafeInteger(severityCounts[severity]) || severityCounts[severity] < 0) {
      fatal(`npm audit returned an invalid metadata count for ${severity}. (${label})`);
    }
  }

  let gatedVulnerabilities = 0;
  for (const [packageName, vuln] of Object.entries(vulnerabilities)) {
    if (typeof vuln !== 'object' || vuln === null || !Array.isArray(vuln.via)) {
      malformed.push(`${label}: ${packageName}: invalid vulnerability shape`);
      continue;
    }
    if (GATED.has(vuln.severity)) gatedVulnerabilities++;
    for (const via of vuln.via) {
      if (typeof via !== 'object' || !GATED.has(via.severity)) continue;
      const id = String(via.url ?? '').split('/').pop();
      if (!id) {
        malformed.push(`${label}: ${packageName}: ${via.severity} advisory has no stable URL-derived id`);
        continue;
      }
      const entry = found.get(id) ?? {
        package: via.name ?? packageName,
        severity: via.severity,
        title: via.title ?? 'untitled advisory',
        trees: new Set(),
      };
      entry.trees.add(label);
      found.set(id, entry);
    }
  }

  const reportedGated = [...GATED].reduce((total, severity) => total + severityCounts[severity], 0);
  if (gatedVulnerabilities !== reportedGated) {
    malformed.push(
      `${label}: metadata reports ${reportedGated} gated vulnerabilities, ` +
      `but the vulnerabilities map contains ${gatedVulnerabilities}`
    );
  }
  if (reportedGated > 0 && gatedVulnerabilities > 0 && found.size === 0) {
    malformed.push(`${label}: gated vulnerabilities were reported but no identifiable root advisory was found`);
  }
}

const unexpected = [...found].filter(([id]) => !ALLOWLIST[id]);
const stale = Object.keys(ALLOWLIST).filter(id => !found.has(id));

for (const [id, { package: pkg, severity, title, trees }] of found) {
  const where = `${pkg}  ${id}  [${[...trees].join(', ')}]`;
  if (ALLOWLIST[id]) console.log(`· allowed  ${severity.padEnd(8)} ${where}\n           ${ALLOWLIST[id].reason}`);
  else console.error(`✖ BLOCKING ${severity.padEnd(8)} ${where}\n           ${title}`);
}

if (stale.length) {
  console.error(
    `\n✖ Stale audit allowlist entr${stale.length === 1 ? 'y' : 'ies'}: ${stale.join(', ')}\n` +
      `  No longer present in any audited tree — remove from ALLOWLIST in scripts/audit-gate.mjs.`
  );
}

if (malformed.length) {
  console.error(`\n✖ Malformed npm audit report:\n${malformed.map(item => `  - ${item}`).join('\n')}`);
}

if (unexpected.length || stale.length || malformed.length) {
  console.error(
    `\naudit-gate: FAILED (${unexpected.length} unallowed, ${stale.length} stale, ` +
    `${malformed.length} malformed)`
  );
  process.exit(1);
}

console.log(
  `\naudit-gate: OK — no unallowed gated advisories in ${TREES.map(t => t.label).join(', ')}.`
);
