import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PILOT_ENV, pilotSettings, provisionPilot, refusePilotSeed } from "./v2/pilot-bootstrap.mjs";
import { withoutPracticePrincipal } from "./v2/schema.mjs";
import { database } from "./v2/settings.mjs";
import { mainDefinition } from "./v2/test/main-routines.mjs";

const strong = name => `pilot-${name}-0123456789abcdefghij`;
const url = (login, password, host = "postgres:5432", db = database) => `postgresql://${login}:${encodeURIComponent(password)}@${host}/${db}`;
const pilotEnv = () => ({
  JOBGUARD_ENV: "pilot_no_charge",
  MIGRATION_DATABASE_URL: url("jobguard_v2_admin", strong("admin")),
  DATABASE_URL: url("jobguard_runtime", strong("runtime")),
  RUNTIME_DATABASE_URL: url("jobguard_runtime", strong("runtime")),
  IDENTITY_DATABASE_URL: url("jobguard_identity", strong("identity")),
  WORKER_DATABASE_URL: url("jobguard_v2_actions", strong("actions")),
  GRAPHILE_DATABASE_URL: url("jobguard_v2_queue", strong("queue")),
  SHADOW_DATABASE_URL: url("jobguard_v2_shadow", strong("shadow")),
});

test("P1c pilot settings take the deployment's own logins on postgres:5432/jobguard_v2_local", () => {
  const settings = pilotSettings(pilotEnv());
  assert.equal(PILOT_ENV, "pilot_no_charge");
  assert.equal(settings.runtimePassword, strong("runtime"));
  assert.deepEqual(settings.logins, { identity: strong("identity"), actions: strong("actions"), queue: strong("queue"), shadow: strong("shadow") });
  assert.equal(settings.graphileUrl, pilotEnv().GRAPHILE_DATABASE_URL);
  assert.equal(new URL(settings.migrationUrl).username, "jobguard_v2_admin");
});

test("P1c pilot settings refuse the wrong mode, target, login, options or weak and shared passwords", () => {
  for (const JOBGUARD_ENV of [undefined, "pilot", "synthetic_demo", "production"]) {
    assert.throws(() => pilotSettings({ ...pilotEnv(), JOBGUARD_ENV }), /requires JOBGUARD_ENV=pilot_no_charge/u);
  }
  const refused = {
    DATABASE_URL: [url("jobguard_runtime", strong("runtime"), "127.0.0.1:56432"), url("jobguard_runtime", strong("runtime"), "postgres:5433"),
      url("jobguard_runtime", strong("runtime"), "postgres:5432", "jobguard_pilot"), url("jobguard_identity", strong("runtime")),
      `${url("jobguard_runtime", strong("runtime"))}?sslmode=disable`, "mysql://jobguard_runtime:x@postgres:5432/jobguard_v2_local", "not a url"],
    IDENTITY_DATABASE_URL: [url("jobguard_identity", "v2-local-identity-only"), url("jobguard_identity", "short"), url("jobguard_identity", strong("admin")),
      url("jobguard_identity", `${strong("identity")}neon.tech`)],
    MIGRATION_DATABASE_URL: [url("postgres", strong("admin")), url("jobguard_v2_admin", "v2-local-admin-only")],
    SHADOW_DATABASE_URL: [undefined, ""],
  };
  for (const [name, values] of Object.entries(refused)) {
    for (const value of values) {
      const env = { ...pilotEnv(), [name]: value };
      if (name === "DATABASE_URL") env.RUNTIME_DATABASE_URL = value;
      assert.throws(() => pilotSettings(env), Error, `${name}=${value}`);
    }
  }
  assert.throws(() => pilotSettings({ ...pilotEnv(), DATABASE_URL: url("jobguard_runtime", strong("other")) }), /must equal RUNTIME_DATABASE_URL/u);
  // A refusal names the setting, never its value.
  try { pilotSettings({ ...pilotEnv(), IDENTITY_DATABASE_URL: url("jobguard_identity", "short") }); } catch (error) { assert.doesNotMatch(error.message, /short/u); }
});

test("P1a refuses demo seed in pilot before even reading the database", async () => {
  await assert.rejects(refusePilotSeed({ query() { throw new Error("must not query"); } }, { JOBGUARD_ENV: "pilot_no_charge" }), /forbidden in pilot/u);
});

test("P1a refuses bootstrap without pilot before taking a database lock", async () => {
  for (const env of [{}, { JOBGUARD_ENV: "pilot" }, { JOBGUARD_ENV: "synthetic_demo" }]) {
    await assert.rejects(provisionPilot({ query() { throw new Error("must not query"); } }, {}, env), /requires JOBGUARD_ENV=pilot_no_charge/u);
  }
});

test("P1c pilot drops exactly 2001's fixed practice principal and keeps its schema", () => {
  const sql = readFileSync(new URL("./v2/migrations/2001_practice_quote.sql", import.meta.url), "utf8");
  const pilot = withoutPracticePrincipal(sql);
  assert.doesNotMatch(pilot, /INSERT INTO/u);
  assert.match(pilot, /CREATE POLICY v2_practice_firm ON app\.job/u);
  assert.match(pilot, /pg_get_functiondef\(routine\)/u);
  assert.ok(pilot.trimEnd().endsWith("END\n$v2$;"));
  assert.equal(sql.length - pilot.length, sql.slice(sql.indexOf("  -- Existing linked practice"), sql.lastIndexOf("END\n$v2$;")).length);
  // Anything else in that block, or a second block, refuses pilot instead of running unreviewed SQL.
  assert.throws(() => withoutPracticePrincipal(sql.replace("ON CONFLICT DO NOTHING;\n  INSERT INTO identity", "ON CONFLICT DO NOTHING;\n  DELETE FROM app.job;\n  INSERT INTO identity")), /has changed/u);
  assert.throws(() => withoutPracticePrincipal(sql.replace("  -- Existing linked", "  -- Existing linked")
    .replace("END\n$v2$;", "  -- Existing linked practice commands require their fixed internal principal.\nEND\n$v2$;")), /has changed/u);
  assert.throws(() => withoutPracticePrincipal("SELECT 1;"), /has changed/u);
});

test("P1c rehearsal and pilot share one schema step; only the rehearsal keeps the principal and seeds", () => {
  const rehearsal = readFileSync(new URL("./v2/bootstrap.mjs", import.meta.url), "utf8");
  const pilot = readFileSync(new URL("./v2/pilot-bootstrap.mjs", import.meta.url), "utf8");
  assert.match(rehearsal, /provisionV2Schema\(client, \{[^}]*logins: rehearsalLogins,[^}]*practicePrincipal: true,/su);
  assert.match(pilot, /provisionV2Schema\(client, \{ \.\.\.targets, practicePrincipal: false \}\)/u);
  assert.doesNotMatch(pilot, /seedV2|logins: rehearsalLogins/u);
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
