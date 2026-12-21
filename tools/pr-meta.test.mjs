// Faster build plan fix E (Ben, 21 Dec 2026): builder model and tier lines, and RED worked out from the files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assessMeta, modelFamily, parseMeta, redFiles, testSetupFiles } from "./pr-meta.mjs";

const BEFORE = new Date("2026-12-22T00:00:00Z"), AFTER = new Date("2027-01-04T00:00:00Z");

test("reads the two lines, bold or listed", () => {
  assert.deepEqual(parseMeta("**Builder model:** Opus 5.5\n**Tier:** RED (money)"), { builder: "Opus 5.5", family: "opus", tierText: "RED (money)", tier: "red" });
  assert.deepEqual(parseMeta("- Builder model: Sonnet 5.6\n- Tier: routine (T2)"), { builder: "Sonnet 5.6", family: "sonnet", tierText: "routine (T2)", tier: "routine" });
  assert.deepEqual(parseMeta("nothing"), { builder: null, family: null, tierText: null, tier: null });
  assert.equal(modelFamily("desktop Codex"), "codex");
  assert.equal(modelFamily("Claude Opus 5.5 pre-review"), "opus");
});

test("RED from files: migrations, sign-in, money and firm separation; never Markdown or lane files", () => {
  for (const file of ["packages/db/migrations/2350_v2_pilot_event.sql", "tools/v2/migrations/x.sql", "apps/api/src/auth/auth-provider.ts",
    "apps/web/app/sign-in/page.tsx", "packages/db/src/practice-session.ts", "apps/web/app/api/jobs/[id]/payments/route.ts",
    "apps/api/src/final-account.application.ts", "packages/db/src/tenancy.ts"]) assert.deepEqual(redFiles([file]), [file], file);
  for (const file of ["apps/web/app/(designed)/more/feature-menu.ts", "apps/web/app/ui/undo.tsx", "tools/v2/reading-age.mjs",
    "docs/payments.md", "config/lanes/v2-payments.json"]) assert.deepEqual(redFiles([file]), [], file);
});

test("test-setup files", () => {
  assert.deepEqual(testSetupFiles([".github/workflows/ci.yml", "tools/ci-plan.mjs", "tools/merge-train.mjs", "tools/pr-meta.mjs", "tools/v2/start.mjs"]),
    [".github/workflows/ci.yml", "tools/ci-plan.mjs", "tools/merge-train.mjs", "tools/pr-meta.mjs"]);
});

test("refuses RED built by Sonnet; warns on routine built by Opus; RED can't be talked down", () => {
  assert.deepEqual(assessMeta({ body: "Builder model: Sonnet 5.6\nTier: RED", files: [], now: BEFORE }).refusals, ["RED work is built by Opus, never Sonnet: move it to an Opus builder"]);
  const sneaky = assessMeta({ body: "Builder model: Sonnet 5.6\nTier: routine", files: ["packages/db/migrations/2399_x.sql"], now: BEFORE });
  assert.equal(sneaky.red, true);
  assert.match(sneaky.refusals.join(), /never Sonnet/u);
  assert.match(sneaky.warnings.join(), /treated as RED/u);
  assert.equal(assessMeta({ title: "[RED] FM-M1", body: "Builder model: Opus 5.5\nTier: routine", files: [], now: BEFORE }).red, true);
  assert.match(assessMeta({ body: "Builder model: Opus 5.5\nTier: routine", files: ["apps/web/app/ui/undo.tsx"], now: BEFORE }).warnings.join(), /built by Opus/u);
});

test("a missing line warns until 4 Jan 2027, then refuses", () => {
  const before = assessMeta({ body: "", files: [], now: BEFORE });
  assert.deepEqual(before.refusals, []);
  assert.equal(before.warnings.length, 2);
  assert.equal(assessMeta({ body: "", files: [], now: AFTER }).refusals.length, 2);
});

test("the CI entry fails on a refusal and passes with warnings", () => {
  const script = fileURLToPath(new URL("./pr-meta.mjs", import.meta.url));
  const run = (env) => spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  assert.equal(run({ PR_BODY: "Builder model: Opus 5.5\nTier: RED", PR_FILES: "packages/db/migrations/2399_x.sql" }).status, 0);
  const refused = run({ PR_BODY: "Builder model: Sonnet 5.6\nTier: RED", PR_FILES: "" });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /::error::RED work is built by Opus/u);
});

test("a wrong path RED: an Opus builder may lower it with a reason; Sonnet can't; a stated RED or [RED] title never lowers", () => {
  const files = ["apps/web/app/(designed)/money/page.tsx"];
  const opus = assessMeta({ body: "Builder model: Opus 5.5\nTier: routine\nNot RED because: wording only, no money logic", files, now: BEFORE });
  assert.equal(opus.red, false);
  assert.match(opus.warnings.join(), /path RED lowered by the Opus builder: wording only/u);
  const sonnet = assessMeta({ body: "Builder model: Sonnet 5.6\nTier: routine\nNot RED because: wording only", files, now: BEFORE });
  assert.equal(sonnet.red, true);
  assert.match(sonnet.warnings.join(), /only an Opus builder can lower/u);
  assert.equal(assessMeta({ body: "Builder model: Opus 5.5\nTier: RED\nNot RED because: x", files, now: BEFORE }).red, true);
  assert.equal(assessMeta({ title: "[RED] x", body: "Builder model: Opus 5.5\nTier: routine\nNot RED because: x", files, now: BEFORE }).red, true);
});

test("a missing or unknown Tier means a full run: only a stated routine piece takes the quick path", () => {
  assert.equal(assessMeta({ body: "Builder model: Sonnet 5.6\nTier: routine", files: [], now: BEFORE }).fullRun, false);
  for (const body of ["", "Builder model: Sonnet 5.6", "Tier: soon"]) assert.equal(assessMeta({ body, files: [], now: BEFORE }).fullRun, true, body);
});
