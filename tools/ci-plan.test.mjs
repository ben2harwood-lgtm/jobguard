import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_ARGS, planCi, provenFullRun } from "./ci-plan.mjs";

const ready = { event: "pull_request", draft: false };
const strip = ({ reason, ...rest }) => rest;
const full = { mode: "full", runDb: true, runWeb: true, runSeed: true };

test("pushes and unknown pull request state run everything", () => {
  assert.deepEqual(strip(planCi({ event: "push", files: [] })), full);
  for (const input of [{ ...ready, draft: undefined, files: ["README.md"] }, { ...ready, files: undefined }, { ...ready, files: [] }]) {
    assert.deepEqual(strip(planCi(input)), full, JSON.stringify(input));
  }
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
  // Unknown files still fail closed, and the label never changes a ready or unknown-state run.
  assert.equal(planCi({ ...ready, draft: true, fullCi: true, files: [] }).mode, "full");
  assert.equal(planCi({ ...ready, draft: undefined, fullCi: true, files: ["README.md"] }).mode, "full");
  assert.equal(planCi({ ...ready, draft: true, fullCi: false, files: ["packages/db/migrations/2091.sql"] }).mode, "quick");
});

const readyQuick = { mode: "ready-quick", runDb: true, runWeb: false, runSeed: false };
test("every code, contract or fixture change runs the DB suite; with full-ci it runs everything", () => {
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

test("A: a ready routine pull request runs the quick checks and the DB shards only", () => {
  const plan = planCi({ ...ready, files: ["apps/web/app/(designed)/more/feature-menu.ts"] });
  assert.deepEqual(strip(plan), readyQuick);
  assert.match(plan.reason, /batch/u);
});

test("B: a RED pull request always runs everything, label or not", () => {
  assert.deepEqual(strip(planCi({ ...ready, red: true, files: ["apps/web/app/page.tsx"] })), full);
  // A RED draft without the label is still a quick draft: drafts never claim a full result.
  assert.equal(planCi({ ...ready, draft: true, red: true, files: ["apps/web/app/page.tsx"] }).mode, "quick");
});

test("C: a batch (train/*) pull request always runs everything, draft or not", () => {
  for (const draft of [true, false]) {
    assert.deepEqual(strip(planCi({ ...ready, draft, headRef: "train/20261221-a", files: ["apps/web/app/page.tsx"] })), full);
  }
  // A branch merely containing "train" is not a batch.
  assert.equal(planCi({ ...ready, headRef: "claude/train-fix", files: ["apps/web/app/page.tsx"] }).mode, "ready-quick");
});

test("D: a push repeats nothing heavy only when its exact commit has a proven full run", () => {
  assert.deepEqual(strip(planCi({ event: "push", files: [], provenFull: true })), { mode: "proven", runDb: false, runWeb: false, runSeed: false });
  for (const provenFull of [false, undefined, "true", 1]) assert.deepEqual(strip(planCi({ event: "push", files: [], provenFull })), full, String(provenFull));
  // Proof never shortens a pull request run.
  assert.equal(planCi({ ...ready, provenFull: true, files: ["apps/web/app/page.tsx"] }).mode, "ready-quick");
});

test("D: only a completed, successful full-proof check from GitHub Actions on the same commit counts", async () => {
  const sha = "a".repeat(40);
  const run = (over = {}) => ({ name: "full-proof", head_sha: sha, status: "completed", conclusion: "success", app: { slug: "github-actions" }, ...over });
  const answer = (runs) => async (path) => { assert.equal(path, `commits/${sha}/check-runs?check_name=full-proof&per_page=100`); return { check_runs: runs }; };
  assert.equal(await provenFullRun(sha, answer([run()])), true);
  for (const bad of [{ conclusion: "cancelled" }, { conclusion: "skipped" }, { conclusion: "failure" }, { status: "in_progress", conclusion: null },
    { head_sha: "b".repeat(40) }, { name: "checks" }, { app: { slug: "someone-else" } }]) {
    assert.equal(await provenFullRun(sha, answer([run(bad)])), false, JSON.stringify(bad));
  }
  assert.equal(await provenFullRun(sha, answer([])), false, "no proof");
  assert.equal(await provenFullRun(sha, async () => { throw new Error("API down"); }), false, "API error runs everything");
  assert.equal(await provenFullRun("abc", answer([run()])), false, "not a full sha");
});

test("plain documentation and lane files skip the heavy suites", () => {
  assert.deepEqual(strip(planCi({ ...ready, files: ["README.md", "reviews/v2/x.md", "docs/guide.md", "config/lanes/v2-x.json"] })),
    { mode: "docs", runDb: false, runWeb: false, runSeed: false });
});

test("a moved contract lists its old path, so moving it into docs still runs everything", () => {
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
