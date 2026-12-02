import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const AUDIT_ARGS = Object.freeze(["audit", "--json", "--audit-level=low", "--ignore-registry-errors=false", "--ignore-unfixable=false"]);
const severities = ["info", "low", "moderate", "high", "critical"];
export const AUDIT_EXCEPTIONS = Object.freeze([Object.freeze({
  advisory: "GHSA-fc5q-39xc-vjpf",
  module: "picomatch",
  severity: "high",
  // pnpm's registry report uses this exact sentinel for an unfixable advisory.
  patched: "<0.0.0",
  pathPrefix: undefined,
  reason: "no patched release; dev/build tooling only; Ben 17 Nov 2026",
  expires: "2026-12-17",
}), Object.freeze({
  advisory: "GHSA-ghv9-86vm-4v8m",
  module: "cross-spawn",
  severity: "critical",
  // The fix (7.1.0, published 28 Nov 2026) is still inside the 14-day minimumReleaseAge, so it cannot be installed yet.
  patched: ">=7.1.0",
  pathPrefix: "apps__mobile>expo>",
  reason: "fix 7.1.0 is inside the 14-day release-age rule until 12 Dec; Expo mobile dev tooling only (every expo path); bump due 12 Dec 2026; Ben full-autonomy 30 Nov 2026",
  expires: "2026-12-12",
}), Object.freeze({
  advisory: "GHSA-6jpm-p5cq-9q44",
  module: "terser",
  severity: "moderate",
  // The fix (5.51.3, published 20 Nov 2026) is still inside the 14-day minimumReleaseAge until 4 Dec.
  patched: ">=5.51.3",
  pathPrefix: undefined,
  reason: "fix 5.51.3 is inside the 14-day release-age rule until 4 Dec; build tooling only (sourcemap leak); bump due 4 Dec 2026; Ben full-autonomy 30 Nov 2026",
  expires: "2026-12-06",
}), Object.freeze({
  advisory: "GHSA-w73w-hhm4-q25p",
  module: "node-forge",
  severity: "low",
  // The fix (1.4.4, published 23 Nov 2026) is still inside the 14-day minimumReleaseAge until 7 Dec.
  patched: ">=1.4.4",
  pathPrefix: "apps__mobile>expo>",
  reason: "fix 1.4.4 is inside the 14-day release-age rule until 7 Dec; Expo mobile dev tooling only; bump due 7 Dec 2026; Ben full-autonomy 30 Nov 2026",
  expires: "2026-12-10",
}), Object.freeze({
  advisory: "GHSA-25mm-r35j-6hgm",
  module: "tar",
  severity: "high",
  // The fix (8.0.0, published 28 Nov 2026) is a major bump still inside the 14-day minimumReleaseAge until 12 Dec.
  patched: ">=8.0.0",
  pathPrefix: "apps__mobile>expo>",
  reason: "fix 8.0.0 is inside the 14-day release-age rule until 12 Dec; Expo mobile dev tooling only; bump due 12 Dec 2026; Ben full-autonomy 30 Nov 2026",
  expires: "2026-12-14",
})]);

function applicableExceptions(report, counts, now) {
  if (!Number.isFinite(now.getTime())) return;
  const today = now.toISOString().slice(0, 10);
  const advisories = report.advisories;
  if (!advisories || typeof advisories !== "object" || Array.isArray(advisories)) return;
  const entries = Object.values(advisories);
  if (!entries.length) return;
  const used = new Set();
  const expected = Object.fromEntries(severities.map((s) => [s, 0]));
  for (const entry of entries) {
    const exception = AUDIT_EXCEPTIONS.find((candidate) => entry?.github_advisory_id === candidate.advisory &&
      entry.module_name === candidate.module && entry.severity === candidate.severity &&
      entry.patched_versions === candidate.patched &&
      Array.isArray(entry.findings) && entry.findings.length > 0 &&
      entry.findings.every((finding) => Array.isArray(finding?.paths) && finding.paths.length > 0 &&
        finding.paths.every((path) => typeof path === "string" &&
          path.split(">").every(Boolean) && path.split(">").at(-1) === candidate.module &&
          (!candidate.pathPrefix || path.startsWith(candidate.pathPrefix)))));
    if (!exception || today > exception.expires) return;
    used.add(exception);
    // pnpm counts findings (installed versions), not advisories or dependency paths.
    expected[entry.severity] += entry.findings.length;
  }
  // Reconcile every reported finding; missing details must never hide another vulnerability.
  if (severities.some((s) => counts[s] !== expected[s])) return;
  return [...used];
}

export function assessAudit(result, { now = new Date() } = {}) {
  if (result.error || result.signal || !Number.isInteger(result.status)) return { code: 2, message: "Dependency scan did not complete. This is not a clean scan." };
  let report;
  try { report = JSON.parse(result.stdout); }
  catch { return { code: 2, message: "Dependency scan returned invalid JSON. This is not a clean scan." }; }
  const counts = report?.metadata?.vulnerabilities;
  if (report?.error || !counts || severities.some((severity) => !Number.isSafeInteger(counts[severity]) || counts[severity] < 0)) {
    return { code: 2, message: "Dependency scan returned an error or incomplete vulnerability counts. This is not a clean scan.", report };
  }
  const total = severities.reduce((sum, severity) => sum + counts[severity], 0);
  if (total && (result.status === 0 || result.status === 1)) {
    const exceptions = applicableExceptions(report, counts, now);
    if (exceptions) return { code: 0, message: `Dependency scan completed with ${exceptions.length === 1 ? "one named exception" : `${exceptions.length} named exceptions`} applied: ${exceptions.map((e) => `${e.advisory} (${e.module}, ${e.severity}); ${e.reason}; expires ${e.expires} (inclusive, UTC)`).join("; ")}.`, report };
  }
  if (total) return { code: 1, message: `Dependency scan found ${total} advisory findings (${severities.map((s) => `${s}: ${counts[s]}`).join(", ")}). No exceptions were applied.`, report };
  if (result.status !== 0) return { code: 2, message: `Dependency scan exited ${result.status}; zero reported findings are not accepted as a successful scan.`, report };
  return { code: 0, message: "Dependency scan completed: no known vulnerabilities reported by the registry for this lockfile.", report };
}

export function runAudit({ runner = spawnSync, cwd = process.cwd() } = {}) {
  return assessAudit(runner(process.platform === "win32" ? "pnpm.cmd" : "pnpm", AUDIT_ARGS, {
    cwd, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runAudit();
  if (result.report) console.log(JSON.stringify(result.report, null, 2));
  console.log(result.message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Dependency vulnerability scan\n\n${result.message}\n\nScope: production, development and optional dependencies. Registry lookup failures fail the job. This is a vulnerability scan, not a licence/provenance review.\n`);
  process.exitCode = result.code;
}
