import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { assessAudit, runAudit, AUDIT_ARGS, AUDIT_EXCEPTIONS } from "./dependency-audit.mjs";

const clean = () => ({ status: 0, stdout: JSON.stringify({ metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } } }) });
test("only a completed clean registry response passes", () => assert.equal(assessAudit(clean()).code, 0));
for (const severity of ["low", "moderate", "high", "critical"]) test(`${severity} findings fail rather than being waived`, () => {
  const result = clean(), report = JSON.parse(result.stdout); report.metadata.vulnerabilities[severity] = 1;
  assert.equal(assessAudit({ ...result, status: 1, stdout: JSON.stringify(report) }).code, 1);
});
test("registry failures do not become successful zero-finding scans", () => assert.equal(assessAudit({ ...clean(), status: 1 }).code, 2));
test("unavailable executable and timeout both fail closed", () => {
  assert.equal(assessAudit({ error: new Error("ENOENT"), status: null }).code, 2);
  assert.equal(assessAudit({ signal: "SIGTERM", status: null }).code, 2);
});
test("empty, malformed and incomplete responses fail closed", () => {
  for (const stdout of ["", "<html>registry outage</html>", "{}", '{"error":"registry error"}']) assert.equal(assessAudit({ status: 0, stdout }).code, 2);
});
test("negative or nonnumeric severity counts fail closed", () => {
  for (const value of [-1, "0", null]) { const report = JSON.parse(clean().stdout); report.metadata.vulnerabilities.high = value; assert.equal(assessAudit({ status: 0, stdout: JSON.stringify(report) }).code, 2); }
});
test("audit runner uses all dependency scopes and cannot ignore registry or unfixable errors", () => {
  let invocation;
  const result = runAudit({ runner: (...args) => { invocation = args; return clean(); } });
  assert.equal(result.code, 0); assert.deepEqual(invocation[1], AUDIT_ARGS);
  assert.ok(AUDIT_ARGS.includes("--ignore-registry-errors=false")); assert.ok(AUDIT_ARGS.includes("--ignore-unfixable=false"));
  assert.ok(!AUDIT_ARGS.includes("--prod") && !AUDIT_ARGS.includes("--dev") && !AUDIT_ARGS.includes("--no-optional"));
  assert.equal(invocation[2].timeout, 120_000);
});
test("CI really scans private repositories on pushes and PRs without continue-on-error", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.split("  dependency-review:\n")[1];
  assert.ok(job, "Keep the existing dependency-review check identity");
  assert.match(job, /run: node tools\/dependency-audit\.mjs/u);
  assert.match(job, /pnpm install --frozen-lockfile --ignore-scripts/u);
  assert.doesNotMatch(job, /\bif:|continue-on-error|Skip dependency|dependency-review-action/u);
  assert.doesNotMatch(workflow, /LANE_BASE_REF.*github\.base_ref/u);
});

const approvedDate = () => new Date("2026-11-17T21:30:54Z");
const picomatch = () => ({
  github_advisory_id: "GHSA-fc5q-39xc-vjpf", module_name: "picomatch", severity: "high",
  patched_versions: "<0.0.0",
  findings: [
    { version: "4.0.7", paths: [".>@nestjs/cli>picomatch", "apps/web>vite>picomatch"] },
    { version: "4.0.4", paths: [".>vitest>picomatch"] },
  ],
});
const findingsResult = (entries = [picomatch()]) => {
  const report = JSON.parse(clean().stdout);
  report.advisories = Object.fromEntries(entries.map((entry, index) => [index, entry]));
  for (const entry of entries) report.metadata.vulnerabilities[entry.severity] += Math.max(1, entry.findings?.length ?? 0);
  return { status: 1, stdout: JSON.stringify(report) };
};
const assessFindings = (entries, now = approvedDate()) => assessAudit(findingsResult(entries), { now });

const TAR_IDS = [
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
const FORGE_IDS = [
  ["GHSA-4f24-j528-49r3", "low", ">=1.5.0"],
  ["GHSA-8vcw-c7rf-mfwq", "low", ">=1.5.0"],
  ["GHSA-v27q-xm59-5w47", "moderate", ">=1.4.6"],
  ["GHSA-j9p8-jr9h-jf4f", "moderate", ">=1.5.0"],
  ["GHSA-9qhm-wq3j-j774", "high", ">=1.5.0"],
  ["GHSA-q5xr-2c22-5qfr", "high", ">=1.4.6"],
  ["GHSA-cr65-7wx4-q5vw", "low", ">=1.4.6"]
];
const GLOB_IDS = [["GHSA-ph72-6qx5-m2gq", "moderate", ">=15.0.5"], ["GHSA-w4g8-mp59-hhc3", "low", ">=15.0.14"]];
test("allowlist contains exactly the approved, dated exceptions", () => {
  assert.deepEqual(AUDIT_EXCEPTIONS, [{
    advisory: "GHSA-fc5q-39xc-vjpf", module: "picomatch", severity: "high", patched: "<0.0.0", pathPrefix: undefined,
    reason: "no patched release; dev/build tooling only; Ben 17 Nov 2026", expires: "2026-12-17",
  }, {
    advisory: "GHSA-w3gc-668g-rf8f", module: "cross-spawn", severity: "high", patched: ">=7.1.1",
    pathPrefix: "apps__mobile>expo>",
    reason: "fix 7.1.1 is inside the 14-day release-age rule until 12 Dec; Expo mobile dev tooling only (every expo path); bump due 13 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-14",
  }, {
    advisory: "GHSA-3924-r96c-gp9w", module: "minimatch", severity: "low", patched: ">=11.0.10",
    pathPrefix: "apps__api>@nestjs/cli>",
    reason: "fix 11.0.10 is inside the 14-day release-age rule until 14 Dec; build/dev tooling only: the audit reports the apps/api @nestjs/cli path, and the same minimatch 11.0.9 copy is also reached through glob under react-native and OpenNext, which are dev/build tooling too and never shipped at runtime; any other path reported fails the scan; bump due 14 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-16",
  }, ...FORGE_IDS.map(([advisory, severity, patched]) => ({
    advisory, module: "node-forge", severity, patched, pathPrefix: "apps__mobile>expo>@expo/cli>",
    reason: "fixes 1.4.6 and 1.5.0 (both published 27 Dec 2026) are inside the 14-day release-age rule until 10 Jan; Expo CLI mobile dev tooling only (the one reviewed copy under @expo/cli, used for local dev-server certificates, never shipped at runtime); any other path reported fails the scan; bump to 1.5.0 due 11 Jan 2027; coordinator 28-29 Dec 2026",
    expires: "2027-01-11",
  })), ...TAR_IDS.map(([advisory, severity, patched]) => ({
    advisory, module: "tar", severity, patched, pathPrefix: "apps__mobile>expo>@expo/cli>",
    reason: "the only fix, tar 8, breaks Expo CLI 54 prebuild (tar 8 extract needs input or file; mobile build failed on #1447, 15 Dec; re-checked 29 Dec on tar 8.2.3, and the newest Expo 54 CLI, 54.0.28, still needs tar ^7.5.2); Expo CLI mobile dev tooling only (the one reviewed copy under @expo/cli); renewed past the 3 Jan pilot start, re-check or move Expo to tar 8 by 14 Jan; coordinator 29 Dec 2026",
    expires: "2027-01-14",
  })), ...GLOB_IDS.map(([advisory, severity, patched]) => ({
    advisory, module: "glob", severity, patched, pathPrefix: "apps__api>@nestjs/cli>",
    reason: "the one fix, glob 15.0.14 (published 25 Dec 2026), is inside the 14-day release-age rule until 8 Jan; build tooling only (the one glob 14.0.9 copy under apps/api's @nestjs/cli, never shipped at runtime); any other path reported fails the scan; bump glob for @nestjs/cli by 9 Jan 2027; Ben chose a dated exception to 9 Jan, 2 Jan 2027",
    expires: "2027-01-09",
  }))]);
  assert.ok(Object.isFrozen(AUDIT_EXCEPTIONS) && AUDIT_EXCEPTIONS.every((e) => Object.isFrozen(e)));
});
test("exception applies to every picomatch path and names the exception plainly", () => {
  const result = assessFindings();
  assert.equal(result.code, 0);
  assert.match(result.message, /one named exception applied: GHSA-fc5q-39xc-vjpf \(picomatch, high\)/u);
  assert.match(result.message, /Ben 17 Nov 2026; expires 2026-12-17/u);
  assert.doesNotMatch(result.message, /no known vulnerabilities/iu);
});
test("real pnpm shape: one advisory with two installed-version findings and high count 2 applies", () => {
  const result = findingsResult(), report = JSON.parse(result.stdout);
  assert.equal(Object.keys(report.advisories).length, 1);
  assert.deepEqual(report.advisories[0].findings.map(({ version }) => version), ["4.0.7", "4.0.4"]);
  assert.equal(report.metadata.vulnerabilities.high, 2);
  assert.equal(assessAudit(result, { now: approvedDate() }).code, 0);
});
test("counts exceeding or understating the actual findings still fail", () => {
  const result = findingsResult(), report = JSON.parse(result.stdout);
  for (const count of [1, 3]) {
    report.metadata.vulnerabilities.high = count;
    assert.equal(assessAudit({ ...result, stdout: JSON.stringify(report) }, { now: approvedDate() }).code, 1);
  }
});
test("different advisory, module or severity is never waived", () => {
  for (const change of [
    { github_advisory_id: "GHSA-other-advisory" }, { module_name: "another-module" },
    ...["info", "low", "moderate", "critical"].map((severity) => ({ severity })),
  ]) assert.equal(assessFindings([{ ...picomatch(), ...change }]).code, 1);
});
test("every affected path must end in the exact module", () => {
  for (const path of [".>vite>other", ".>picomatch>other", ".>picomatch-extra", "", null, ".>>picomatch"]) {
    const entry = picomatch();
    entry.findings[1].paths.push(path);
    assert.equal(assessFindings([entry]).code, 1);
  }
});
test("exception expires after the approved date in UTC and invalid dates fail closed", () => {
  assert.equal(assessFindings(undefined, new Date("2026-12-17T23:59:59.999Z")).code, 0);
  assert.equal(assessFindings(undefined, new Date("2026-12-18T00:00:00Z")).code, 1);
  assert.equal(assessFindings(undefined, new Date("invalid")).code, 1);
});
test("patched versions or absent patch information disable the exception", () => {
  for (const patched_versions of [">=4.0.8", "4.0.8", "*", "", null, undefined]) {
    assert.equal(assessFindings([{ ...picomatch(), patched_versions }]).code, 1);
  }
});
test("mixed findings and omitted advisory details fail closed", () => {
  assert.equal(assessFindings([picomatch(), { ...picomatch(), github_advisory_id: "GHSA-another-advisory" }]).code, 1);
  const result = findingsResult(), report = JSON.parse(result.stdout);
  report.metadata.vulnerabilities.high += 1;
  assert.equal(assessAudit({ ...result, stdout: JSON.stringify(report) }, { now: approvedDate() }).code, 1);
  for (const advisories of [undefined, {}, [], { missing: null }]) {
    report.advisories = advisories;
    report.metadata.vulnerabilities.high = 1;
    assert.equal(assessAudit({ ...result, stdout: JSON.stringify(report) }, { now: approvedDate() }).code, 1);
  }
});
test("missing or malformed affected findings cannot qualify", () => {
  for (const findings of [undefined, [], [null], [{}], [{ paths: [] }], [{ paths: "picomatch" }]]) {
    assert.equal(assessFindings([{ ...picomatch(), findings }]).code, 1);
  }
});
test("allowed-looking findings never waive scan errors", () => {
  const result = findingsResult();
  for (const change of [{ error: new Error("lookup failed") }, { signal: "SIGTERM" }, { status: null }, { status: 2 }]) {
    assert.notEqual(assessAudit({ ...result, ...change }, { now: approvedDate() }).code, 0);
  }
  const report = JSON.parse(result.stdout);
  report.error = "registry lookup failed";
  assert.equal(assessAudit({ ...result, stdout: JSON.stringify(report) }, { now: approvedDate() }).code, 2);
  delete report.error;
  delete report.metadata.vulnerabilities.low;
  assert.equal(assessAudit({ ...result, stdout: JSON.stringify(report) }, { now: approvedDate() }).code, 2);
  assert.equal(assessAudit({ status: 0, stdout: "null" }).code, 2);
});
test("CLI success and step summary both disclose the exception", () => {
  const dir = mkdtempSync(join(tmpdir(), "dependency-audit-"));
  try {
    const executable = join(dir, "pnpm"), summary = join(dir, "summary.md");
    writeFileSync(executable, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(findingsResult().stdout)}); process.exitCode = 1;\n`);
    chmodSync(executable, 0o755);
    // Exercise the production CLI and summary writer with only the clock and registry response faked.
    const clock = join(dir, "clock.mjs");
    writeFileSync(clock, `const RealDate = Date; globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : ["2026-11-17T21:30:54Z"])); } };\n`);
    const stdout = execFileSync(process.execPath, ["--import", clock, new URL("./dependency-audit.mjs", import.meta.url).pathname], {
      encoding: "utf8", env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GITHUB_STEP_SUMMARY: summary },
    });
    for (const output of [stdout, readFileSync(summary, "utf8")]) {
      assert.match(output, /one named exception applied: GHSA-fc5q-39xc-vjpf \(picomatch, high\)/u);
      assert.match(output, /expires 2026-12-17/u);
      assert.doesNotMatch(output, /no known vulnerabilities/iu);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const crossSpawn = () => ({
  github_advisory_id: "GHSA-w3gc-668g-rf8f", module_name: "cross-spawn", severity: "high", patched_versions: ">=7.1.1",
  findings: [{ version: "7.1.0", paths: [
    "apps__mobile>expo>@expo/cli>@expo/spawn-async>cross-spawn",
    "apps__mobile>expo>@expo/fingerprint>@expo/spawn-async>cross-spawn",
    "apps__mobile>expo>expo-modules-autolinking>@expo/spawn-async>cross-spawn",
  ] }],
});
const crossSpawnDate = () => new Date("2026-12-01T07:00:00Z");
test("cross-spawn exception applies on its own and names itself plainly", () => {
  const result = assessFindings([crossSpawn()], crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /one named exception applied: GHSA-w3gc-668g-rf8f \(cross-spawn, high\)/u);
  assert.match(result.message, /expires 2026-12-14/u);
});
test("cross-spawn advisories fixed in 7.1.0 are never waived, even before their former expiry", () => {
  for (const [github_advisory_id, severity] of [["GHSA-ghv9-86vm-4v8m", "critical"], ["GHSA-m6qr-m48x-3xhh", "high"]]) {
    const entry = { ...crossSpawn(), github_advisory_id, severity, patched_versions: ">=7.1.0" };
    entry.findings[0].version = "7.0.6";
    for (const now of [crossSpawnDate(), new Date("2026-12-12T23:59:59Z")]) {
      assert.equal(assessFindings([entry], now).code, 1);
      assert.equal(assessFindings([picomatch(), crossSpawn(), entry], now).code, 1);
    }
  }
});
test("both exceptions together are named and counted per severity", () => {
  const result = assessFindings([picomatch(), crossSpawn()], crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /2 named exceptions applied/u);
});
test("cross-spawn exception expires, is limited to the Expo mobile paths and never hides other findings", () => {
  assert.equal(assessFindings([crossSpawn()], new Date("2026-12-14T23:59:59Z")).code, 0);
  assert.equal(assessFindings([crossSpawn()], new Date("2026-12-15T00:00:00Z")).code, 1);
  assert.equal(assessFindings([picomatch(), crossSpawn()], new Date("2026-12-15T00:00:00Z")).code, 1);
  const elsewhere = crossSpawn(); elsewhere.findings[0].paths.push("apps__api>something>cross-spawn");
  assert.equal(assessFindings([elsewhere], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([{ ...crossSpawn(), patched_versions: "<0.0.0" }], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([{ ...crossSpawn(), severity: "critical" }], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([crossSpawn(), { ...crossSpawn(), github_advisory_id: "GHSA-other-advisory" }], crossSpawnDate()).code, 1);
});

const tar = () => ({
  github_advisory_id: "GHSA-25mm-r35j-6hgm", module_name: "tar", severity: "high", patched_versions: ">=8.0.0",
  findings: [{ version: "7.5.22", paths: ["apps__mobile>expo>@expo/cli>tar"] }],
});
test("tar exception applies with the others, stays on Expo paths, expires and never hides other findings", () => {
  const result = assessFindings([crossSpawn(), tar()], crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /2 named exceptions applied/u);
  assert.match(result.message, /GHSA-25mm-r35j-6hgm \(tar, high\)/u);
  assert.equal(assessFindings([tar()], new Date("2027-01-14T23:59:59Z")).code, 0);
  assert.equal(assessFindings([tar()], new Date("2027-01-15T00:00:00Z")).code, 1);
  const elsewhere = tar(); elsewhere.findings[0].paths.push("apps__api>something>tar");
  assert.equal(assessFindings([elsewhere], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([{ ...tar(), patched_versions: ">=7.5.24" }], crossSpawnDate()).code, 1);
});

const tarAll = () => TAR_IDS.map(([id, severity, patched]) => ({
  github_advisory_id: id, module_name: "tar", severity, patched_versions: patched,
  findings: [{ version: "7.5.22", paths: ["apps__mobile>expo>@expo/cli>tar"] }],
}));
test("a second minimatch path, or a tar path outside @expo/cli, is not waived", () => {
  const minimatch = { github_advisory_id: "GHSA-3924-r96c-gp9w", module_name: "minimatch", severity: "low", patched_versions: ">=11.0.10",
    findings: [{ version: "11.0.9", paths: ["apps__api>@nestjs/cli>glob>minimatch"] }] };
  assert.equal(assessFindings([minimatch], crossSpawnDate()).code, 0);
  const mixed = { ...minimatch, findings: [{ version: "11.0.9", paths: ["apps__api>@nestjs/cli>glob>minimatch", "apps__mobile>expo>@expo/cli>glob>minimatch"] }] };
  assert.equal(assessFindings([mixed], crossSpawnDate()).code, 1);
  const sibling = { ...tarAll()[0], findings: [{ version: "7.5.22", paths: ["apps__mobile>expo>@expo/cli>tar"] }] };
  assert.equal(assessFindings([sibling], crossSpawnDate()).code, 0);
  const elsewhere = { ...tarAll()[0], findings: [{ version: "7.5.22", paths: ["apps__mobile>expo>other-expo-package>tar"] }] };
  assert.equal(assessFindings([elsewhere], crossSpawnDate()).code, 1);
});
test("all twenty-three tar advisories apply together with the others, and an unlisted tar advisory still fails", () => {
  const minimatch = { github_advisory_id: "GHSA-3924-r96c-gp9w", module_name: "minimatch", severity: "low", patched_versions: ">=11.0.10",
    findings: [{ version: "11.0.9", paths: ["apps__api>@nestjs/cli>glob>minimatch"] }] };
  const all = [crossSpawn(), minimatch, ...tarAll()];
  const result = assessFindings(all, crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /25 named exceptions applied/u);
  const extra = { ...tarAll()[0], github_advisory_id: "GHSA-new-new-new1" };
  assert.equal(assessFindings([...all, extra], crossSpawnDate()).code, 1);
  assert.equal(assessFindings(all, new Date("2026-12-15T00:00:00Z")).code, 1);
});

// 28 Dec: node-forge's fix appeared on 27 Dec, inside the 14-day release age; the unlisted finding also made every tar
// exception drop, so dependency-review failed on plain v2/main.
const forge = () => ({
  github_advisory_id: "GHSA-4f24-j528-49r3", module_name: "node-forge", severity: "low", patched_versions: ">=1.5.0",
  findings: [{ version: "1.4.4", paths: ["apps__mobile>expo>@expo/cli>node-forge"] }],
});
test("node-forge exception applies with every tar advisory, stays on the @expo/cli path and expires after 11 Jan", () => {
  const forgeDay = new Date("2026-12-28T19:00:00Z");
  const result = assessFindings([forge(), ...tarAll()], forgeDay);
  assert.equal(result.code, 0);
  assert.match(result.message, /24 named exceptions applied/u);
  assert.match(result.message, /GHSA-4f24-j528-49r3 \(node-forge, low\)/u);
  assert.equal(assessFindings([forge()], new Date("2027-01-11T23:59:59Z")).code, 0);
  assert.equal(assessFindings([forge()], new Date("2027-01-12T00:00:00Z")).code, 1);
  const elsewhere = forge(); elsewhere.findings[0].paths.push("apps__api>something>node-forge");
  assert.equal(assessFindings([elsewhere], forgeDay).code, 1);
  assert.equal(assessFindings([{ ...forge(), severity: "high" }], forgeDay).code, 1);
  assert.equal(assessFindings([{ ...forge(), patched_versions: ">=1.5.1" }], forgeDay).code, 1);
});
// 29 Dec: six more node-forge advisories were published late on 28 Dec, with the same 27 Dec fixes. Only the full set,
// matching the real registry report, passes; an eighth unlisted node-forge advisory still fails everything.
const forgeAll = () => FORGE_IDS.map(([id, severity, patched]) => ({
  github_advisory_id: id, module_name: "node-forge", severity, patched_versions: patched,
  findings: [{ version: "1.4.4", paths: ["apps__mobile>expo>@expo/cli>node-forge"] }],
}));
test("all seven node-forge advisories apply with every tar advisory, stay on @expo/cli and expire after 11 Jan", () => {
  const day = new Date("2026-12-29T02:00:00Z");
  const result = assessFindings([...forgeAll(), ...tarAll()], day);
  assert.equal(result.code, 0);
  assert.match(result.message, /30 named exceptions applied/u);
  assert.match(result.message, /GHSA-9qhm-wq3j-j774 \(node-forge, high\)/u);
  assert.equal(assessFindings(forgeAll(), new Date("2027-01-11T23:59:59Z")).code, 0);
  assert.equal(assessFindings(forgeAll(), new Date("2027-01-12T00:00:00Z")).code, 1);
  const extra = { ...forgeAll()[0], github_advisory_id: "GHSA-new-forg-e001" };
  assert.equal(assessFindings([...forgeAll(), extra], day).code, 1);
  const offPath = forgeAll(); offPath[4].findings[0].paths.push("apps__web>something>node-forge");
  assert.equal(assessFindings(offPath, day).code, 1);
  const critical = forgeAll(); critical[4] = { ...critical[4], severity: "critical" };
  assert.equal(assessFindings(critical, day).code, 1);
  const otherFix = forgeAll(); otherFix[5] = { ...otherFix[5], patched_versions: ">=1.5.0" };
  assert.equal(assessFindings(otherFix, day).code, 1);
});
// 2 Jan 2027: two glob advisories on the @nestjs/cli copy (14.0.9) whose fix, 15.0.14, is inside the release age until
// 8 Jan. Ben chose a dated exception to 9 Jan. Only the exact two, on that path, with those fixes, pass, and only until 9 Jan.
const globAll = () => GLOB_IDS.map(([id, severity, patched]) => ({
  github_advisory_id: id, module_name: "glob", severity, patched_versions: patched,
  findings: [{ version: "14.0.9", paths: ["apps__api>@nestjs/cli>glob"] }],
}));
test("the two glob advisories apply alone and with every tar advisory, stay on @nestjs/cli and expire after 9 Jan", () => {
  const day = new Date("2027-01-02T12:00:00Z");
  const alone = assessFindings(globAll(), day);
  assert.equal(alone.code, 0);
  assert.match(alone.message, /2 named exceptions applied/u);
  assert.match(alone.message, /GHSA-w4g8-mp59-hhc3 \(glob, low\)/u);
  assert.equal(assessFindings([...globAll(), ...tarAll()], day).code, 0);
  assert.equal(assessFindings(globAll(), new Date("2027-01-09T23:59:59Z")).code, 0);
  assert.equal(assessFindings(globAll(), new Date("2027-01-10T00:00:00Z")).code, 1);
  const extra = { ...globAll()[0], github_advisory_id: "GHSA-new-glob-0001" };
  assert.equal(assessFindings([...globAll(), extra], day).code, 1);
  const offPath = globAll(); offPath[1].findings[0].paths.push("apps__web>something>glob");
  assert.equal(assessFindings(offPath, day).code, 1);
  const high = globAll(); high[0] = { ...high[0], severity: "high" };
  assert.equal(assessFindings(high, day).code, 1);
  const otherFix = globAll(); otherFix[1] = { ...otherFix[1], patched_versions: ">=15.0.15" };
  assert.equal(assessFindings(otherFix, day).code, 1);
});
