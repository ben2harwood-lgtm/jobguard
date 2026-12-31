import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_ARGS, planCi } from "./ci-plan.mjs";

const ready = { event: "pull_request", draft: false };
const strip = ({ reason, ...rest }) => rest;
const full = { mode: "full", runDb: true, runWeb: true, runSeed: true };
const readyQuick = { mode: "ready-quick", runDb: true, runWeb: false, runSeed: false };

// Execute the workflow's actual aggregate scripts, as the workflow regression suite does.
const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
function aggregate(job, plan, results) {
  const body = workflow.match(new RegExp(`^  ${job}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|(?![\\s\\S]))`, "m"))?.[1];
  const script = body?.match(/^        run: \|\n((?:^          .*\n)+)/m)?.[1];
  assert.ok(script, `${job}: expected a literal aggregate script`);
  const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-u", "-o", "pipefail", "-c", script.replace(/^          /gm, "")], {
    encoding: "utf8",
    env: { MODE: plan.mode, RUN_DB: String(plan.runDb), RUN_WEB: String(plan.runWeb), RUN_SEED: String(plan.runSeed), PLAN: "success", ...results },
  });
  assert.ifError(result.error);
  return result;
}

test("a ready PR without full-ci keeps core DB checks but cannot pass the merge gate", () => {
  const plan = planCi({ ...ready, files: ["apps/web/app/page.tsx"] });
  assert.deepEqual(strip(plan), readyQuick);
  assert.equal(aggregate("core", plan, { CORE_CHECKS: "success", CORE_DB: "success" }).status, 0);
  for (const value of ["failure", "cancelled", "skipped", ""]) {
    assert.equal(aggregate("core", plan, { CORE_CHECKS: "success", CORE_DB: value }).status, 1, `core-db=${value}`);
  }
  const web = aggregate("web", plan, { WEB_SHARDS: "skipped" });
  assert.equal(web.status, 1);
  assert.match(web.stderr, /Heavy suites not run: add the full-ci label when the PR is ready to merge/);
  const results = { CORE: "success", WEB: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success", V2_SEED_REQUIRED: "true", V2_SEED: "skipped" };
  const gate = aggregate("checks", plan, results);
  assert.equal(gate.status, 1);
  assert.match(gate.stderr, /Heavy suites not run: add the full-ci label when the PR is ready to merge/);
  // Even a stale success result cannot turn this plan into a passing gate.
  assert.equal(aggregate("checks", plan, { ...results, V2_SEED: "success" }).status, 1);
});

test("adding full-ci to the same ready PR selects every suite and permits a fully green gate", () => {
  const plan = planCi({ ...ready, fullCi: true, files: ["apps/web/app/page.tsx"] });
  assert.deepEqual(strip(plan), full);
  assert.equal(aggregate("checks", plan, { CORE: "success", WEB: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success", V2_SEED_REQUIRED: "true", V2_SEED: "success" }).status, 0);
  assert.match(workflow, /types: \[[^\]\n]*\blabeled\b/);
  assert.ok(workflow.includes("PR_FULL_CI: ${{ contains(github.event.pull_request.labels.*.name, 'full-ci') }}"));
});

test("pushes and unknown pull request state run everything", () => {
  for (const ref of ["refs/heads/v2/main", "refs/heads/main"]) {
    assert.deepEqual(strip(planCi({ event: "push", ref, files: [] })), full, ref);
  }
  for (const input of [{ ...ready, draft: undefined, files: ["README.md"] }, { ...ready, fullCi: true, files: undefined }, { ...ready, fullCi: true, files: [] }]) {
    assert.deepEqual(strip(planCi(input)), full, JSON.stringify(input));
  }
  // An unknown diff cannot earn the docs exception or bypass the full-ci label.
  for (const files of [undefined, []]) assert.deepEqual(strip(planCi({ ...ready, files })), readyQuick);
});

test("drafts run quick checks only", () => {
  assert.deepEqual(strip(planCi({ ...ready, draft: true, files: ["packages/db/migrations/2091.sql"] })),
    { mode: "quick", runDb: false, runWeb: false, runSeed: false });
});

test("a draft with the full-ci label is planned like a ready pull request", () => {
  assert.deepEqual(strip(planCi({ ...ready, draft: true, fullCi: true, files: ["packages/db/migrations/2091.sql"] })),
    { mode: "full", runDb: true, runWeb: true, runSeed: true });
  assert.deepEqual(strip(planCi({ ...ready, draft: true, fullCi: true, files: ["docs/planning/x.md"] })),
    { mode: "docs", runDb: false, runWeb: false, runSeed: false });
  // Unknown files and draft state still fail closed.
  assert.equal(planCi({ ...ready, draft: true, fullCi: true, files: [] }).mode, "full");
  assert.equal(planCi({ ...ready, draft: undefined, fullCi: true, files: ["README.md"] }).mode, "full");
  assert.equal(planCi({ ...ready, draft: true, fullCi: false, files: ["packages/db/migrations/2091.sql"] }).mode, "quick");
});

test("code, contracts and fixtures need full-ci for heavy suites, including Markdown read by tests", () => {
  for (const file of [
    "apps/web/app/api/jobs/[id]/notice-fixtures/route.ts", "apps/web/app/page.tsx", "apps/mobile/src/capture.js",
    "packages/db/MIGRATIONS.md", "packages/db/migration-notes/0749_x.md", "docs/contracts/lp-0-effective-privileges-v1.json",
    "docs/contracts/recovery-timing-pin-v1.md", "docs/fixtures/a.json", "tools/v2/start.mjs", "tools/notes.md",
    ".github/workflows/ci.yml", "pnpm-lock.yaml", "package.json", "config/ops-alerts.v1.json", "docs/diagram.png",
  ]) {
    assert.deepEqual(strip(planCi({ ...ready, files: ["README.md", file] })), readyQuick, file);
    assert.deepEqual(strip(planCi({ ...ready, fullCi: true, files: ["README.md", file] })), full, file);
  }
});

test("plain documentation and lane files skip the heavy suites", () => {
  for (const fullCi of [false, true]) {
    const plan = planCi({ ...ready, fullCi, files: ["README.md", "reviews/v2/x.md", "docs/guide.md", "config/lanes/v2-x.json"] });
    assert.deepEqual(strip(plan), { mode: "docs", runDb: false, runWeb: false, runSeed: false });
    assert.equal(aggregate("checks", plan, { CORE: "success", WEB: "success", SECRETS: "success", DEPENDENCY_REVIEW: "success", V2_SEED_REQUIRED: "true", V2_SEED: "skipped" }).status, 0);
  }
});

test("a moved contract lists its old path, so moving it into docs still needs full-ci", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-plan-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q");
    mkdirSync(join(dir, "docs/contracts"), { recursive: true });
    writeFileSync(join(dir, "docs/contracts/pin-v1.md"), "a contract\n".repeat(20));
    git("add", "."); git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "move");
    mkdirSync(join(dir, "docs/archive"), { recursive: true });
    git("mv", "docs/contracts/pin-v1.md", "docs/archive/pin-v1.md"); git("commit", "-q", "-m", "move");
    git("checkout", "-q", "-"); git("merge", "-q", "--no-ff", "move", "-m", "merge");
    const files = git(...DIFF_ARGS).split("\0").filter(Boolean).sort();
    assert.deepEqual(files, ["docs/archive/pin-v1.md", "docs/contracts/pin-v1.md"]);
    assert.equal(planCi({ ...ready, files }).mode, "ready-quick");
    assert.equal(planCi({ ...ready, fullCi: true, files }).mode, "full");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
