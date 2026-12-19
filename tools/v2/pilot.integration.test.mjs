// Registered by the full seed suite. Uses an isolated real PostgreSQL cluster;
// it never marks, renames or clears the launcher's rehearsal database.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { deploymentMode, provisionPilot, refusePilotSeed } from "./pilot-bootstrap.mjs";
import { seedV2 } from "./seed.mjs";
import { mainDefinition } from "./test/main-routines.mjs";
import { endPools } from "./test/end-pools.mjs";

const migration = name => readFile(new URL(`../../packages/db/migrations/${name}.sql`, import.meta.url), "utf8");
const guard = "\n  IF app.v2_is_pilot() THEN RETURN; END IF;";

test("P1a real PostgreSQL: empty pilot, immutable marker, upgrade and rehearsal isolation", { timeout: 240_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-p1a-"));
  const port = await freePort(60400, 100);
  const password = "p1a-isolated-test-only";
  const postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "postgres", password,
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  let control, admin, client;
  const savedMode = process.env.JOBGUARD_ENV;
  try {
    await postgres.initialise();
    await postgres.start();
    const connection = { host: "127.0.0.1", port, user: "postgres", password, max: 1 };
    control = new Pool({ ...connection, database: "postgres" });
    await control.query("CREATE DATABASE jobguard_v2_local");
    admin = new Pool({ ...connection, database: "jobguard_v2_local" });
    client = await admin.connect();
    process.env.JOBGUARD_ENV = "pilot";

    await t.test("fresh pilot bootstrap leaves no firms, users, jobs or money and refuses replay", async () => {
      await provisionPilot(client, password);
      assert.equal(await deploymentMode(client), "pilot");
      for (const relation of ["control_plane.tenant", "identity.identity_user", "app.account", "app.membership",
        "app.job", "app.firm_profile", "control_plane.identity_practice_company", "app.journal", "app.audit_event"]) {
        assert.equal((await client.query(`SELECT count(*)::int AS n FROM ${relation}`)).rows[0].n, 0, relation);
      }
      await assert.rejects(provisionPilot(client, password), /already marked/u);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM app.v2_deployment")).rows[0].n, 1);
      await assert.rejects(seedV2(client, "unused"), /forbidden in pilot/u);
      await assert.rejects(refusePilotSeed(client, { JOBGUARD_ENV: "synthetic_demo" }), /forbidden in pilot/u);
    });

    await t.test("marker refuses update, delete, truncate and another insert, including the owner", async () => {
      for (const sql of ["UPDATE app.v2_deployment SET mode='rehearsal'", "DELETE FROM app.v2_deployment", "TRUNCATE app.v2_deployment"]) {
        await assert.rejects(client.query(sql), /V2_DEPLOYMENT_IMMUTABLE/u);
      }
      await assert.rejects(client.query("INSERT INTO app.v2_deployment(mode) VALUES ('rehearsal')"), /duplicate key/u);
      await client.query("SET ROLE jobguard_migration");
      try {
        await assert.rejects(client.query("UPDATE app.v2_deployment SET mode='rehearsal'"), /V2_DEPLOYMENT_IMMUTABLE/u);
      } finally { await client.query("RESET ROLE"); }
    });

    await t.test("catalog and real service-role SQL deny all marker access; boolean is readable", async () => {
      const table = (await client.query(`SELECT relrowsecurity,relforcerowsecurity,pg_get_userbyid(relowner) AS owner
        FROM pg_class WHERE oid='app.v2_deployment'::regclass`)).rows[0];
      assert.deepEqual(table, { relrowsecurity: true, relforcerowsecurity: true, owner: "jobguard_migration" });
      const fn = (await client.query(`SELECT prosecdef,proconfig,pg_get_userbyid(proowner) AS owner
        FROM pg_proc WHERE oid='app.v2_is_pilot()'::regprocedure`)).rows[0];
      assert.equal(fn.prosecdef, true);
      assert.equal(fn.owner, "jobguard_migration");
      assert.deepEqual(fn.proconfig, ["search_path=pg_catalog, pg_temp"]);
      assert.equal((await client.query(`SELECT EXISTS (SELECT FROM pg_proc p,
        aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE p.oid='app.v2_is_pilot()'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE') AS allowed`)).rows[0].allowed, false);
      for (const role of ["jobguard_runtime", "jobguard_identity", "jobguard_worker"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1,'app.v2_deployment','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS allowed", [role])).rows[0].allowed, false);
        await client.query(`SET ROLE ${role}`);
        try {
          for (const sql of ["SELECT * FROM app.v2_deployment", "INSERT INTO app.v2_deployment(mode) VALUES ('pilot')",
            "UPDATE app.v2_deployment SET mode='rehearsal'", "DELETE FROM app.v2_deployment", "TRUNCATE app.v2_deployment"]) {
            await assert.rejects(client.query(sql), /permission denied/u);
          }
          // Runtime calls the boolean directly. Identity holds no USAGE on schema app (0000 grants it to
          // runtime only), so it reaches the marker only through definer routines such as lp6_session_authority.
          if (role === "jobguard_runtime") assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, true);
          else await assert.rejects(client.query("SELECT app.v2_is_pilot() AS pilot"), /permission denied/u);
        } finally { await client.query("RESET ROLE"); }
      }
    });

    await t.test("upgrade from the exact predecessor body preserves owner/grants and adds only the pilot guard", async () => {
      // Reconstitute P1a's exact pre-upgrade objects; every earlier migration
      // remains installed. These operations are isolated test-administrator setup.
      const before = mainDefinition("app.lp6_session_authority");
      await client.query(before.statement);
      await client.query("DROP TABLE app.v2_deployment; DROP FUNCTION app.v2_is_pilot(); DROP FUNCTION app.v2_deployment_immutable()");
      const catalog = () => client.query(`SELECT prosrc,proacl,prosecdef,proconfig,proowner
        FROM pg_proc WHERE oid='app.lp6_session_authority(text,text,uuid)'::regprocedure`);
      const original = (await catalog()).rows[0];
      await client.query(await migration("2273_v2_deployment"));
      assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, false, "absent marker");
      await client.query(await migration("2276_v2_pilot_linked_practice_off"));
      const upgraded = (await catalog()).rows[0];
      assert.deepEqual({ ...upgraded, prosrc: upgraded.prosrc.replace(guard, "") }, original);
      await client.query(await migration("2276_v2_pilot_linked_practice_off"));
      assert.deepEqual((await catalog()).rows[0], upgraded, "reapplying SQL adds no extra guard");
      await client.query("BEGIN");
      await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");
      assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, true);
      await client.query("ROLLBACK");
      assert.equal(await deploymentMode(client), null, "failure leaves no marker");
    });

    await t.test("seeded upgrade and a rehearsal marker both refuse pilot initialization", async () => {
      await client.query("BEGIN");
      await client.query("INSERT INTO control_plane.tenant(id) VALUES ('11111111-1111-4111-8111-111111111111')");
      await assert.rejects(provisionPilot(client, password), /existing seed or identity data/u);
      await client.query("ROLLBACK");
      await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('rehearsal')");
      assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, false);
      await assert.rejects(provisionPilot(client, password), /already marked/u);
      await refusePilotSeed(client, { JOBGUARD_ENV: "synthetic_demo" });
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK"); client.release(); }
    // Every connection has closed before the server stops (see endPools).
    await endPools(admin, control);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

export async function checkRehearsalGuard(admin, credential, tenant) {
  assert.equal((await admin.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, false);
  assert.equal((await admin.query("SELECT * FROM app.lp6_session_authority('practice',$1,$2)", [credential, tenant])).rowCount, 1,
    "positive control: same linked credential works in rehearsal");
  const client = await admin.connect();
  try {
    // Roll back the isolated marker replacement and retain the seeded rehearsal.
    await client.query("BEGIN");
    await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
    await client.query("UPDATE app.v2_deployment SET mode='pilot'");
    await client.query("SET LOCAL ROLE jobguard_binding_owner");
    for (const kind of ["practice", "practice_read"]) {
      const result = await client.query("SELECT * FROM app.lp6_session_authority($1,$2,$3)", [kind, credential, tenant]);
      assert.equal(result.rowCount, 0, "pilot returns before linked/anonymous practice authority");
    }
    await client.query("RESET ROLE");
    for (const kind of ["practice", "practice_read"]) {
      await client.query("SAVEPOINT pilot_refusal");
      await client.query("SET LOCAL ROLE jobguard_runtime");
      // 0562 refuses a missing authority through the NOT NULL binding columns;
      // it has no separate typed-null branch. Preserve that existing contract.
      await assert.rejects(client.query("SELECT app.bind_request($1,$2,$3)", [kind, credential, tenant]),
        error => error.code === "23502" && error.table === "request_binding");
      await client.query("ROLLBACK TO SAVEPOINT pilot_refusal");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM control_plane.request_binding WHERE transaction_id=pg_current_xact_id_if_assigned()")).rows[0].n, 0);
    }
  } finally { await client.query("ROLLBACK"); client.release(); }
  assert.equal((await admin.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, false);
}
