import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pilotSettings, provisionPilot, refusePilotSeed } from "./v2/pilot-bootstrap.mjs";
import { database } from "./v2/settings.mjs";
import { mainDefinition } from "./v2/test/main-routines.mjs";

test("P1a pilot bootstrap keeps the exact V2 target allowlist and requires pilot", () => {
  const env = { JOBGUARD_ENV: "pilot", JOBGUARD_LOCAL_V2: "1", JOBGUARD_V2_BACKEND: "embedded" };
  assert.equal(new URL(pilotSettings(env).DATABASE_URL).pathname, `/${database}`);
  for (const JOBGUARD_ENV of [undefined, "synthetic_demo", "local"]) {
    assert.throws(() => pilotSettings({ ...env, JOBGUARD_ENV }), /requires/u);
  }
  assert.throws(() => pilotSettings({ ...env, DATABASE_URL: "postgresql://127.0.0.1:55432/jobguard" }), /must match/u);
});

test("P1a refuses demo seed in pilot before even reading the database", async () => {
  await assert.rejects(refusePilotSeed({ query() { throw new Error("must not query"); } }, { JOBGUARD_ENV: "pilot" }), /forbidden in pilot/u);
});

test("P1a refuses bootstrap without pilot before taking a database lock", async () => {
  await assert.rejects(provisionPilot({ query() { throw new Error("must not query"); } }, "unused", {}), /requires JOBGUARD_ENV=pilot/u);
});

test("P1a linked-practice guard matches 0765's exact branch and is before anonymous authority", () => {
  const original = mainDefinition("app.lp6_session_authority");
  assert.equal(original.file, "0765_lp11_bound_tenant_rls.sql");
  assert.equal(original.body.split("IF practice_kind='credential' THEN").length, 2);
  assert.ok(original.body.indexOf("IF practice_kind='credential' THEN") < original.body.indexOf("app.anonymous_practice_authority"));
  const migration = readFileSync(new URL("../packages/db/migrations/2276_v2_pilot_linked_practice_off.sql", import.meta.url), "utf8");
  assert.match(migration, /IF app\.v2_is_pilot\(\) THEN RETURN; END IF;/u);
  assert.match(migration, /pg_get_functiondef/u);
});
