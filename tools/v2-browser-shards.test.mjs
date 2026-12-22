import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { browserTestFiles, fridaySpec, gatedElsewhere, shards } from "./v2/browser-shards.mjs";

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
