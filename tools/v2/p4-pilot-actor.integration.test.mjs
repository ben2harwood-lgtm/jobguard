// P4 (migration 2343): in pilot the V2 actor routines answer only the member of a REAL identity-session binding.
// Uses an isolated real PostgreSQL cluster; it never touches the launcher's rehearsal database.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { provisionPilot } from "./pilot-bootstrap.mjs";

const TENANT = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const ACTOR = "66666666-6666-4666-8666-666666666666";
const EDITORS = ["v2_work_plan_editor", "v2_walk_editor"];

// Bind this transaction the way LP-6 does, then ask both editors as runtime. Rolls back.
async function ask(client, binding, { tenantSetting = TENANT, presented = "a".repeat(64) } = {}) {
  await client.query("BEGIN");
  try {
    if (binding) {
      await client.query(`INSERT INTO control_plane.request_binding
        (environment_id,transaction_id,credential_kind,session_ref,tenant_id,actor_id,expires_at,scope_job_id,scope_command_type)
        VALUES (extract(epoch FROM pg_postmaster_start_time())::text||':'||(SELECT oid::text FROM pg_database WHERE datname=current_database()),
          pg_current_xact_id(),$1,'session-ref',$2,$3,clock_timestamp() + $4::interval,$5,$6)`,
      [binding.kind, binding.tenant ?? TENANT, ACTOR, binding.expires ?? "5 minutes",
        ...(binding.kind === "customer_portal_delegated" ? [OTHER, "JobSource.customer_message"] : [null, null])]);
    } else await client.query("SELECT pg_current_xact_id()");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantSetting]);
    await client.query("SET LOCAL ROLE jobguard_runtime");
    const answers = [];
    for (const editor of EDITORS) answers.push((await client.query(`SELECT app.${editor}($1) AS id`, [presented])).rows[0].id);
    return answers;
  } finally { await client.query("ROLLBACK"); }
}

test("P4 2343 real PostgreSQL: pilot actor comes only from a real-session binding", { timeout: 240_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-p4-"));
  const port = await freePort(60500, 100);
  const password = "p4-isolated-test-only";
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
    await provisionPilot(client, password);

    await t.test("a real binding names its member for both editors, whatever digest is presented", async () => {
      assert.deepEqual(await ask(client, { kind: "real" }), [ACTOR, ACTOR]);
      assert.deepEqual(await ask(client, { kind: "real" }, { presented: "" }), [ACTOR, ACTOR]);
    });

    await t.test("no binding, other kinds, another tenant or an expired binding name nobody", async () => {
      assert.deepEqual(await ask(client, null), [null, null]);
      for (const kind of ["practice", "contractor_practice", "customer_portal_delegated"]) {
        assert.deepEqual(await ask(client, { kind }), [null, null], kind);
      }
      assert.deepEqual(await ask(client, { kind: "real", tenant: OTHER }), [null, null], "binding for another tenant");
      assert.deepEqual(await ask(client, { kind: "real" }, { tenantSetting: OTHER }), [null, null], "working in another tenant");
      assert.deepEqual(await ask(client, { kind: "real" }, { tenantSetting: "" }), [null, null], "no working tenant");
      assert.deepEqual(await ask(client, { kind: "real", expires: "-1 second" }), [null, null], "expired");
    });

    await t.test("rehearsal keeps the linked-practice body: a real binding names nobody", async () => {
      await client.query("BEGIN");
      try {
        // Isolated test administrator only: flip this throwaway database's marker inside a rolled-back transaction.
        await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
        await client.query("UPDATE app.v2_deployment SET mode='rehearsal'");
        await client.query("SAVEPOINT rehearsal");
        await client.query(`INSERT INTO control_plane.request_binding
          (environment_id,transaction_id,credential_kind,session_ref,tenant_id,actor_id,expires_at)
          VALUES (extract(epoch FROM pg_postmaster_start_time())::text||':'||(SELECT oid::text FROM pg_database WHERE datname=current_database()),
            pg_current_xact_id(),'real','session-ref',$1,$2,clock_timestamp() + interval '5 minutes')`, [TENANT, ACTOR]);
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [TENANT]);
        await client.query("SET LOCAL ROLE jobguard_runtime");
        assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, false);
        for (const editor of EDITORS) {
          assert.equal((await client.query(`SELECT app.${editor}($1) AS id`, ["a".repeat(64)])).rows[0].id, null, editor);
        }
      } finally { await client.query("ROLLBACK"); }
      assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, true);
    });

    await t.test("owners, grants and definer settings", async () => {
      const fns = (await client.query(`SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
          has_function_privilege('jobguard_runtime', p.oid, 'EXECUTE') AS runtime,
          has_function_privilege('jobguard_migration', p.oid, 'EXECUTE') AS migration
        FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname = ANY($1) ORDER BY p.proname`,
      [["v2_pilot_bound_real_actor", ...EDITORS]])).rows;
      assert.deepEqual(fns, [
        { proname: "v2_pilot_bound_real_actor", owner: "jobguard_binding_owner", prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], runtime: false, migration: true },
        { proname: "v2_walk_editor", owner: "jobguard_migration", prosecdef: true, proconfig: ["search_path=pg_catalog"], runtime: true, migration: true },
        { proname: "v2_work_plan_editor", owner: "jobguard_migration", prosecdef: true, proconfig: ["search_path=pg_catalog"], runtime: true, migration: true },
      ]);
      assert.equal((await client.query("SELECT has_schema_privilege('jobguard_binding_owner','app','CREATE') AS c")).rows[0].c, false);
    });

    await t.test("2343 runs twice with the same result", async () => {
      const catalog = async () => (await client.query(`SELECT proname, prosrc, proacl::text, proowner FROM pg_proc
        WHERE pronamespace='app'::regnamespace AND proname = ANY($1) ORDER BY proname`, [["v2_pilot_bound_real_actor", ...EDITORS]])).rows;
      const before = await catalog();
      await client.query(await readFile(new URL("../../packages/db/migrations/2343_v2_pilot_real_session_actor.sql", import.meta.url), "utf8"));
      assert.deepEqual(await catalog(), before);
      assert.deepEqual(await ask(client, { kind: "real" }), [ACTOR, ACTOR]);
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    await Promise.all([admin?.end(), control?.end()]);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
