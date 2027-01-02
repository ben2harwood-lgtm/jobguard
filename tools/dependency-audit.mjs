import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const AUDIT_ARGS = Object.freeze(["audit", "--json", "--audit-level=low", "--ignore-registry-errors=false", "--ignore-unfixable=false"]);
const severities = ["info", "low", "moderate", "high", "critical"];
// Every tar advisory below is fixed only by tar 8 (or 7.5.24 / 8.0.2). tar 8 is now past the 14-day minimumReleaseAge, but it
// breaks Expo CLI 54's prebuild (its extract needs input or file), so the one tar copy under Expo's @expo/cli (mobile dev
// tooling) stays on tar 7 under a renewed, time-boxed exception. Re-checked 29 Dec: tar 8.2.3 still refuses Expo CLI 54's
// streaming extract, and the newest Expo 54 CLI (54.0.28) still needs tar ^7.5.2.
const TAR_ADVISORIES = [
  ["GHSA-25mm-r35j-6hgm", "high", ">=8.0.0"],
  ["GHSA-mhqm-9wj8-w7r4", "high", ">=8.0.0"],
  ["GHSA-jmj2-9c5q-vw73", "high", ">=8.0.0"],
  ["GHSA-hqgx-p3r3-2cfg", "high", ">=8.0.0"],
  ["GHSA-gvrf-jx37-rjv5", "high", ">=8.0.0"],
  ["GHSA-6wwr-g865-f46r", "high", ">=8.0.0"],
  ["GHSA-4pf9-5fpx-xmr6", "high", ">=8.0.0"],
  ["GHSA-3wwj-8j6r-q339", "high", ">=8.0.0"],
  ["GHSA-98v3-7xjr-fg83", "high", ">=8.0.0"],
  ["GHSA-wpwg-r92p-fjjh", "high", ">=8.0.0"],
  ["GHSA-rgjp-p5j7-w36x", "high", ">=8.0.0"],
  ["GHSA-qv2w-fc3h-pm27", "high", ">=8.0.0"],
  ["GHSA-p96f-8xj2-g85p", "moderate", ">=8.0.0"],
  ["GHSA-mpg7-vg3p-wc3m", "high", ">=8.0.0"],
  ["GHSA-ffhw-4r4q-5cwv", "high", ">=8.0.0"],
  ["GHSA-7c32-79xj-j3jp", "high", ">=8.0.2"],
  ["GHSA-72fp-85cc-g945", "high", ">=8.0.0"],
  ["GHSA-ph3c-p786-j4rp", "high", ">=7.5.24"],
  ["GHSA-xm6h-2993-3ch9", "high", ">=8.0.0"],
  ["GHSA-9hmx-4f52-v64x", "high", ">=8.0.0"],
  ["GHSA-9239-v992-p74f", "high", ">=8.0.0"],
  ["GHSA-5qxq-cgm8-6j7r", "high", ">=8.0.0"],
  ["GHSA-343g-5v7x-x325", "high", ">=8.0.0"]
];
const tarException = ([advisory, severity, patched]) => Object.freeze({
  advisory,
  module: "tar",
  severity,
  patched,
  pathPrefix: "apps__mobile>expo>@expo/cli>",
  reason: "the only fix, tar 8, breaks Expo CLI 54 prebuild (tar 8 extract needs input or file; mobile build failed on #1447, 15 Dec; re-checked 29 Dec on tar 8.2.3, and the newest Expo 54 CLI, 54.0.28, still needs tar ^7.5.2); Expo CLI mobile dev tooling only (the one reviewed copy under @expo/cli); renewed past the 3 Jan pilot start, re-check or move Expo to tar 8 by 14 Jan; coordinator 29 Dec 2026",
  expires: "2027-01-14",
});

// Every node-forge advisory below was published on 28 Dec 2026. Their fixes, 1.4.6 and 1.5.0, were both published on
// 27 Dec 2026, so they are inside the 14-day minimumReleaseAge until 10 Jan; 1.5.0 fixes all seven. The one copy is
// under Expo's @expo/cli (local dev-server certificates, mobile dev tooling only).
const FORGE_ADVISORIES = [
  ["GHSA-4f24-j528-49r3", "low", ">=1.5.0"],
  ["GHSA-8vcw-c7rf-mfwq", "low", ">=1.5.0"],
  ["GHSA-v27q-xm59-5w47", "moderate", ">=1.4.6"],
  ["GHSA-j9p8-jr9h-jf4f", "moderate", ">=1.5.0"],
  ["GHSA-9qhm-wq3j-j774", "high", ">=1.5.0"],
  ["GHSA-q5xr-2c22-5qfr", "high", ">=1.4.6"],
  ["GHSA-cr65-7wx4-q5vw", "low", ">=1.4.6"]
];
const forgeException = ([advisory, severity, patched]) => Object.freeze({
  advisory,
  module: "node-forge",
  severity,
  patched,
  pathPrefix: "apps__mobile>expo>@expo/cli>",
  reason: "fixes 1.4.6 and 1.5.0 (both published 27 Dec 2026) are inside the 14-day release-age rule until 10 Jan; Expo CLI mobile dev tooling only (the one reviewed copy under @expo/cli, used for local dev-server certificates, never shipped at runtime); any other path reported fails the scan; bump to 1.5.0 due 11 Jan 2027; coordinator 28-29 Dec 2026",
  expires: "2027-01-11",
});

// The two glob advisories below reach only the glob 14.0.9 copy under apps/api's @nestjs/cli (build tooling). Their one
// fix, 15.0.14, was published on 25 Dec 2026, so it is inside the 14-day minimumReleaseAge until 8 Jan.
const GLOB_ADVISORIES = [
  ["GHSA-ph72-6qx5-m2gq", "moderate", ">=15.0.5"],
  ["GHSA-w4g8-mp59-hhc3", "low", ">=15.0.14"]
];
const globException = ([advisory, severity, patched]) => Object.freeze({
  advisory,
  module: "glob",
  severity,
  patched,
  pathPrefix: "apps__api>@nestjs/cli>",
  reason: "the one fix, glob 15.0.14 (published 25 Dec 2026), is inside the 14-day release-age rule until 8 Jan; build tooling only (the one glob 14.0.9 copy under apps/api's @nestjs/cli, never shipped at runtime); any other path reported fails the scan; bump glob for @nestjs/cli by 9 Jan 2027; Ben chose a dated exception to 9 Jan, 2 Jan 2027",
  expires: "2027-01-09",
});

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
  advisory: "GHSA-w3gc-668g-rf8f",
  module: "cross-spawn",
  severity: "high",
  // The fix (7.1.1, published 28 Nov 2026) is still inside the 14-day minimumReleaseAge until 12 Dec.
  patched: ">=7.1.1",
  pathPrefix: "apps__mobile>expo>",
  reason: "fix 7.1.1 is inside the 14-day release-age rule until 12 Dec; Expo mobile dev tooling only (every expo path); bump due 13 Dec 2026; Ben full-autonomy 30 Nov 2026",
  expires: "2026-12-14",
}), Object.freeze({
  advisory: "GHSA-3924-r96c-gp9w",
  module: "minimatch",
  severity: "low",
  // The fix (11.0.10, published 30 Nov 2026) is still inside the 14-day minimumReleaseAge until 14 Dec.
  patched: ">=11.0.10",
  pathPrefix: "apps__api>@nestjs/cli>",
  reason: "fix 11.0.10 is inside the 14-day release-age rule until 14 Dec; build/dev tooling only: the audit reports the apps/api @nestjs/cli path, and the same minimatch 11.0.9 copy is also reached through glob under react-native and OpenNext, which are dev/build tooling too and never shipped at runtime; any other path reported fails the scan; bump due 14 Dec 2026; Ben full-autonomy 30 Nov 2026",
  expires: "2026-12-16",
}), ...FORGE_ADVISORIES.map(forgeException), ...TAR_ADVISORIES.map(tarException), ...GLOB_ADVISORIES.map(globException)]);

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
