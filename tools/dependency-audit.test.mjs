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
  ["GHSA-9239-v992-p74f", "high", ">=8.0.0"]
];
test("allowlist contains exactly the approved, dated exceptions", () => {
  assert.deepEqual(AUDIT_EXCEPTIONS, [{
    advisory: "GHSA-fc5q-39xc-vjpf", module: "picomatch", severity: "high", patched: "<0.0.0", pathPrefix: undefined,
    reason: "no patched release; dev/build tooling only; Ben 17 Nov 2026", expires: "2026-12-17",
  }, {
    advisory: "GHSA-ghv9-86vm-4v8m", module: "cross-spawn", severity: "critical", patched: ">=7.1.0",
    pathPrefix: "apps__mobile>expo>",
    reason: "fix 7.1.0 is inside the 14-day release-age rule until 12 Dec; Expo mobile dev tooling only (every expo path); bump due 12 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-12",
  }, {
    advisory: "GHSA-m6qr-m48x-3xhh", module: "cross-spawn", severity: "high", patched: ">=7.1.0",
    pathPrefix: "apps__mobile>expo>",
    reason: "fix 7.1.0 is inside the 14-day release-age rule until 12 Dec; Expo mobile dev tooling only (every expo path); bump due 12 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-12",
  }, {
    advisory: "GHSA-w3gc-668g-rf8f", module: "cross-spawn", severity: "high", patched: ">=7.1.1",
    pathPrefix: "apps__mobile>expo>",
    reason: "fix 7.1.1 is inside the 14-day release-age rule until 12 Dec; Expo mobile dev tooling only (every expo path); bump due 13 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-14",
  }, {
    advisory: "GHSA-6jpm-p5cq-9q44", module: "terser", severity: "moderate", patched: ">=5.51.3", pathPrefix: undefined,
    reason: "fix 5.51.3 is inside the 14-day release-age rule until 4 Dec; build tooling only (sourcemap leak); bump due 4 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-06",
  }, {
    advisory: "GHSA-w73w-hhm4-q25p", module: "node-forge", severity: "low", patched: ">=1.4.4",
    pathPrefix: "apps__mobile>expo>",
    reason: "fix 1.4.4 is inside the 14-day release-age rule until 7 Dec; Expo mobile dev tooling only; bump due 7 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-10",
  }, {
    advisory: "GHSA-3924-r96c-gp9w", module: "minimatch", severity: "low", patched: ">=11.0.10",
    pathPrefix: "apps__api>@nestjs/cli>",
    reason: "fix 11.0.10 is inside the 14-day release-age rule until 14 Dec; build/dev tooling only: the audit reports the apps/api @nestjs/cli path, and the same minimatch 11.0.9 copy is also reached through glob under react-native and OpenNext, which are dev/build tooling too and never shipped at runtime; any other path reported fails the scan; bump due 14 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-16",
  }, ...TAR_IDS.map(([advisory, severity, patched]) => ({
    advisory, module: "tar", severity, patched, pathPrefix: "apps__mobile>expo>@expo/cli>",
    reason: "fix is inside the 14-day release-age rule until 14 Dec; Expo CLI mobile dev tooling only (the one reviewed copy under @expo/cli); bump due 14 Dec 2026; Ben full-autonomy 30 Nov 2026",
    expires: "2026-12-14",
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
  github_advisory_id: "GHSA-ghv9-86vm-4v8m", module_name: "cross-spawn", severity: "critical", patched_versions: ">=7.1.0",
  findings: [{ version: "7.0.6", paths: [
    "apps__mobile>expo>@expo/cli>@expo/spawn-async>cross-spawn",
    "apps__mobile>expo>@expo/fingerprint>@expo/spawn-async>cross-spawn",
    "apps__mobile>expo>expo-modules-autolinking>@expo/spawn-async>cross-spawn",
  ] }],
});
const crossSpawnDate = () => new Date("2026-12-01T07:00:00Z");
test("cross-spawn exception applies on its own and names itself plainly", () => {
  const result = assessFindings([crossSpawn()], crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /one named exception applied: GHSA-ghv9-86vm-4v8m \(cross-spawn, critical\)/u);
  assert.match(result.message, /expires 2026-12-12/u);
});
test("both exceptions together are named and counted per severity", () => {
  const result = assessFindings([picomatch(), crossSpawn()], crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /2 named exceptions applied/u);
});
test("cross-spawn exception expires, is limited to the Expo mobile paths and never hides other findings", () => {
  assert.equal(assessFindings([crossSpawn()], new Date("2026-12-12T23:59:59Z")).code, 0);
  assert.equal(assessFindings([crossSpawn()], new Date("2026-12-13T00:00:00Z")).code, 1);
  assert.equal(assessFindings([picomatch(), crossSpawn()], new Date("2026-12-13T00:00:00Z")).code, 1);
  const elsewhere = crossSpawn(); elsewhere.findings[0].paths.push("apps__api>something>cross-spawn");
  assert.equal(assessFindings([elsewhere], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([{ ...crossSpawn(), patched_versions: "<0.0.0" }], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([{ ...crossSpawn(), severity: "high" }], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([crossSpawn(), { ...crossSpawn(), github_advisory_id: "GHSA-other-advisory" }], crossSpawnDate()).code, 1);
});

const terser = () => ({
  github_advisory_id: "GHSA-6jpm-p5cq-9q44", module_name: "terser", severity: "moderate", patched_versions: ">=5.51.3",
  findings: [{ version: "5.46.0", paths: [
    "apps__api>@nestjs/cli>webpack>terser-webpack-plugin>terser",
    "apps__web>@opennextjs/cloudflare>@opennextjs/aws>@node-minify/terser>terser",
  ] }],
});
const nodeForge = () => ({
  github_advisory_id: "GHSA-w73w-hhm4-q25p", module_name: "node-forge", severity: "low", patched_versions: ">=1.4.4",
  findings: [{ version: "1.4.3", paths: ["apps__mobile>expo>@expo/cli>node-forge"] }],
});
test("terser and node-forge exceptions apply together with cross-spawn, count per severity and name themselves", () => {
  const result = assessFindings([crossSpawn(), terser(), nodeForge()], crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /3 named exceptions applied/u);
  assert.match(result.message, /GHSA-6jpm-p5cq-9q44 \(terser, moderate\)/u);
  assert.match(result.message, /GHSA-w73w-hhm4-q25p \(node-forge, low\)/u);
});
test("terser and node-forge exceptions expire, stay on their paths and never hide other findings", () => {
  assert.equal(assessFindings([terser()], new Date("2026-12-06T23:59:59Z")).code, 0);
  assert.equal(assessFindings([terser()], new Date("2026-12-07T00:00:00Z")).code, 1);
  assert.equal(assessFindings([nodeForge()], new Date("2026-12-10T23:59:59Z")).code, 0);
  assert.equal(assessFindings([nodeForge()], new Date("2026-12-11T00:00:00Z")).code, 1);
  const elsewhere = nodeForge(); elsewhere.findings[0].paths.push("apps__api>something>node-forge");
  assert.equal(assessFindings([elsewhere], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([{ ...terser(), severity: "high" }], crossSpawnDate()).code, 1);
  assert.equal(assessFindings([terser(), { ...terser(), github_advisory_id: "GHSA-other-advisory" }], crossSpawnDate()).code, 1);
});

const tar = () => ({
  github_advisory_id: "GHSA-25mm-r35j-6hgm", module_name: "tar", severity: "high", patched_versions: ">=8.0.0",
  findings: [{ version: "7.5.22", paths: ["apps__mobile>expo>@expo/cli>tar"] }],
});
test("tar exception applies with the others, stays on Expo paths, expires and never hides other findings", () => {
  const result = assessFindings([crossSpawn(), terser(), nodeForge(), tar()], crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /4 named exceptions applied/u);
  assert.match(result.message, /GHSA-25mm-r35j-6hgm \(tar, high\)/u);
  assert.equal(assessFindings([tar()], new Date("2026-12-14T23:59:59Z")).code, 0);
  assert.equal(assessFindings([tar()], new Date("2026-12-15T00:00:00Z")).code, 1);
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
test("all twenty-one tar advisories apply together with the others, and an unlisted tar advisory still fails", () => {
  const crossSpawn2 = { ...crossSpawn(), github_advisory_id: "GHSA-m6qr-m48x-3xhh", severity: "high" };
  const crossSpawn3 = { ...crossSpawn(), github_advisory_id: "GHSA-w3gc-668g-rf8f", severity: "high", patched_versions: ">=7.1.1" };
  const minimatch = { github_advisory_id: "GHSA-3924-r96c-gp9w", module_name: "minimatch", severity: "low", patched_versions: ">=11.0.10",
    findings: [{ version: "11.0.9", paths: ["apps__api>@nestjs/cli>glob>minimatch"] }] };
  const all = [crossSpawn(), crossSpawn2, crossSpawn3, terser(), nodeForge(), minimatch, ...tarAll()];
  const result = assessFindings(all, crossSpawnDate());
  assert.equal(result.code, 0);
  assert.match(result.message, /27 named exceptions applied/u);
  const extra = { ...tarAll()[0], github_advisory_id: "GHSA-new-new-new1" };
  assert.equal(assessFindings([...all, extra], crossSpawnDate()).code, 1);
  assert.equal(assessFindings(all, new Date("2026-12-15T00:00:00Z")).code, 1);
});
