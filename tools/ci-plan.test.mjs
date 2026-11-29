import assert from "node:assert/strict";
import test from "node:test";
import { planCi } from "./ci-plan.mjs";

const ready = { event: "pull_request", draft: false, baseRef: "v2/main", headRef: "claude/x", title: "feat: x", labels: [] };
const heavy = { runDb: true, runWeb: true, runSeed: true };

test("pushes, main, trains, the full-ci label and unknown state run everything", () => {
  assert.deepEqual({ ...planCi({ event: "push", files: [] }), reason: "" }, { mode: "full", ...heavy, reason: "" });
  for (const input of [
    { ...ready, baseRef: "main", files: ["apps/web/a.ts"] },
    { ...ready, title: "V2 train: K5 + FL-JOB", files: ["apps/web/a.ts"] },
    { ...ready, title: "Train v2-1a: crew", files: ["apps/web/a.ts"] },
    { ...ready, headRef: "claude/v2-train-3", files: ["apps/web/a.ts"] },
    { ...ready, labels: ["full-ci"], files: ["apps/web/a.ts"] },
    { ...ready, draft: undefined, files: ["apps/web/a.ts"] },
    { ...ready, files: undefined },
    { ...ready, files: [] },
  ]) assert.equal(planCi(input).mode, "full", JSON.stringify(input));
});

test("a word containing train is not a train", () => {
  assert.equal(planCi({ ...ready, title: "fix: constraint check", files: ["apps/mobile/a.ts"] }).mode, "affected");
});

test("drafts run quick checks only", () => {
  assert.deepEqual({ ...planCi({ ...ready, draft: true, files: ["tools/x.mjs"] }), reason: "" },
    { mode: "quick", runDb: false, runWeb: false, runSeed: false, reason: "" });
});

test("any code change outside apps/ and packages/ runs everything", () => {
  for (const file of ["tools/v2/start.mjs", ".github/workflows/ci.yml", "pnpm-lock.yaml", "package.json", "turbo.json", "config/agent-lane-assignments.json"]) {
    assert.deepEqual(planCi({ ...ready, files: ["apps/web/a.ts", file] }).mode, "full", file);
  }
});

test("affected mode keeps the DB shards for every DB input and drops them for web-only changes", () => {
  for (const file of ["packages/db/migrations/2091.sql", "packages/core/src/a.ts", "packages/storage/a.ts", "packages/ai/a.ts", "packages/config/a.ts", "apps/api/src/a.ts"]) {
    assert.deepEqual(planCi({ ...ready, files: [file] }), { mode: "affected", ...heavy, reason: "affected packages only" }, file);
  }
  assert.deepEqual(planCi({ ...ready, files: ["apps/web/app/page.tsx", "config/lanes/v2-x.json"] }),
    { mode: "affected", runDb: false, runWeb: true, runSeed: true, reason: "affected packages only" });
});

test("mobile-only and documentation-only changes skip the heavy suites", () => {
  assert.deepEqual(planCi({ ...ready, files: ["apps/mobile/a.ts", "docs/x.md"] }),
    { mode: "affected", runDb: false, runWeb: false, runSeed: false, reason: "affected packages only" });
  assert.deepEqual(planCi({ ...ready, files: ["README.md", "reviews/v2/x.md", "config/lanes/v2-x.json"] }),
    { mode: "affected", runDb: false, runWeb: false, runSeed: false, reason: "documentation only" });
});
