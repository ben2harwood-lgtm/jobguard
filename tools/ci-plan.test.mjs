import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_ARGS, planCi } from "./ci-plan.mjs";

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

test("every code, contract or fixture change runs everything, Markdown read by tests included", () => {
  for (const file of [
    "apps/web/app/api/jobs/[id]/notice-fixtures/route.ts", "apps/web/app/page.tsx", "apps/mobile/src/capture.js",
    "packages/db/MIGRATIONS.md", "packages/db/migration-notes/0749_x.md", "docs/contracts/lp-0-effective-privileges-v1.json",
    "docs/contracts/recovery-timing-pin-v1.md", "docs/fixtures/a.json", "tools/v2/start.mjs", "tools/notes.md",
    ".github/workflows/ci.yml", "pnpm-lock.yaml", "package.json", "config/ops-alerts.v1.json", "docs/diagram.png",
  ]) assert.deepEqual(strip(planCi({ ...ready, files: ["README.md", file] })), full, file);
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
    assert.equal(planCi({ ...ready, files }).mode, "full");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
