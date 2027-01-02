import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { browserTestFiles, fridaySpec, gatedElsewhere, reportProblem, shards } from "./v2/browser-shards.mjs";

const workflow = readFileSync(new URL("../.github/workflows/v2-browser.yml", import.meta.url), "utf8");
const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

test("every V2 browser test runs somewhere: once in a browser shard, or in CI's v2-seed job", () => {
  const sharded = Object.values(shards).flat().filter(file => file !== fridaySpec);
  assert.equal(new Set(sharded).size, sharded.length, "no file is in two shards");
  for (const file of browserTestFiles()) {
    const places = sharded.filter(name => name === file).length + (gatedElsewhere.includes(file) ? 1 : 0);
    assert.equal(places, 1, `${file} runs exactly once`);
  }
  for (const file of gatedElsewhere) assert.ok(ci.includes(`node --test tools/v2/${file}`), `ci.yml still runs ${file}`);
  assert.ok(Object.values(shards).flat().includes(fridaySpec), "the Friday update spec has a shard");
});

test("order: work-stages first, crew-briefs before anything changes the plan, the handover pair last", () => {
  assert.equal(shards[1][0], "work-stages.browser.test.mjs");
  assert.equal(shards[1][1], "crew-briefs.browser.test.mjs");
  assert.deepEqual(shards[1].slice(-2), ["handover.browser.test.mjs", "handover-release.browser.test.mjs"]);
  assert.deepEqual(Object.keys(shards), ["1", "2", "3", "4"]);
  assert.match(workflow, /shard: \["1", "2", "3", "4"\]/u);
});

test("it reports and never gates: no pull request trigger, not in CI's checks gate, hosted runners only", () => {
  const on = workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\npermissions:"));
  assert.doesNotMatch(on, /pull_request/u);
  assert.match(on, /push:\n    branches: \[v2\/main\]/u);
  assert.match(on, /workflow_dispatch/u);
  assert.doesNotMatch(ci, /v2-browser/u);
  assert.match(workflow, /^    runs-on: ubuntu-24\.04$/mu);
  assert.doesNotMatch(workflow, /self-hosted|CI_MAC_RUNNER/u);
  assert.match(workflow, /cancel-in-progress: false/u);
  assert.match(workflow, /persist-credentials: false/u);
  assert.match(workflow, /^permissions:\n  contents: read$/mu);
  // Only the shard number reaches the script, through env, never as an expression inside it.
  const script = workflow.slice(workflow.indexOf("        run: |"));
  assert.doesNotMatch(script, /\$\{\{/u);
});

// A skipped test counts as failed: a file that exits 0 still fails if its report shows a skip, a todo or no test.
function specReport(fixture) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=spec", `tools/v2/test/fixtures/${fixture}`],
    { cwd: new URL("../", import.meta.url), encoding: "utf8", env });
  return { status: run.status, output: run.stdout };
}

test("a file that exits 0 with a skipped test is a failure; one whose tests all pass is not", () => {
  const skipped = specReport("browser-shard-skip.mjs");
  assert.equal(skipped.status, 0, "node exits 0 for a skip, which is why the report is read");
  assert.equal(reportProblem("x.browser.test.mjs", skipped.output), "a test was skipped");
  const passed = specReport("browser-shard-pass.mjs");
  assert.equal(passed.status, 0);
  assert.equal(reportProblem("x.browser.test.mjs", passed.output), null);
});

test("no test, a todo, or a Playwright skip also fail", () => {
  assert.equal(reportProblem("x.browser.test.mjs", ""), "no test ran");
  assert.equal(reportProblem("x.browser.test.mjs", "ℹ tests 0\nℹ skipped 0\nℹ todo 0\n"), "no test ran");
  assert.equal(reportProblem("x.browser.test.mjs", "ℹ tests 2\nℹ skipped 0\nℹ todo 1\n"), "a test is only a todo");
  assert.equal(reportProblem(fridaySpec, "  2 passed (1.2m)\n"), null);
  assert.equal(reportProblem(fridaySpec, "  1 skipped\n  1 passed (1.0m)\n"), "a test was skipped");
  assert.equal(reportProblem(fridaySpec, "Error: no tests found\n"), "no test ran");
});

test("the browser tests run against a built web app, as the pilot serves it, not next dev", () => {
  assert.match(workflow, /"\$\{clean\[@\]\}" JOBGUARD_V2_WEB=built setsid node tools\/v2\/start\.mjs/u);
  const launcher = readFileSync(new URL("./v2/start.mjs", import.meta.url), "utf8");
  assert.match(launcher, /builtWeb \? "start" : "dev"/u);
  for (const value of ["dev", "1"]) {
    const refused = spawnSync(process.execPath, ["tools/v2/start.mjs"],
      { cwd: new URL("../", import.meta.url), encoding: "utf8", env: { PATH: "/missing", JOBGUARD_V2_WEB: value } });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /JOBGUARD_V2_WEB must be built/u);
  }
});

test("the RAMS printed-PDF check can run: the workflow installs pdftotext", () => {
  assert.match(workflow, /apt-get install -y --no-install-recommends poppler-utils/u);
});

test("a file with no test, or with a skipped or todo group, is a failure (real node:test reports)", () => {
  const empty = specReport("browser-shard-empty.mjs");
  assert.equal(empty.status, 0, "node reports the empty file as one passing test");
  assert.equal(reportProblem("browser-shard-empty.mjs", empty.output), "no test ran");
  const group = specReport("browser-shard-describe-skip.mjs");
  assert.equal(group.status, 0);
  assert.equal(reportProblem("browser-shard-describe-skip.mjs", group.output), "a test was skipped");
  assert.equal(reportProblem("x.browser.test.mjs", "✔ passes (1ms)\n﹣ later (0.1ms) # TODO\nℹ tests 1\nℹ skipped 0\nℹ todo 0\n"), "a test is only a todo");
});

test("the warm-up opens the pages the walk, handover, records and money tests meet first", () => {
  for (const path of ["/records", "/handover", "/practice-company", " /money ", "/review", "/walk ", " /today;"]) assert.ok(workflow.includes(path), `${path} is warmed up`);
});
