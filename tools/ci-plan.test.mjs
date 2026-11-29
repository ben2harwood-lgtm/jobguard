import assert from "node:assert/strict";
import test from "node:test";
import { planCi } from "./ci-plan.mjs";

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
