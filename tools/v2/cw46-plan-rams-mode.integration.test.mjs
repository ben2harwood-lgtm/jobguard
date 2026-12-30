// CW-46 plan area (migration 2367): a saved RAMS says which mode wrote it, and the database holds it to the deployment's mode. Uses an isolated real PostgreSQL
// cluster; it never touches the launcher's rehearsal database. Every probe runs in a transaction that rolls back.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";

async function rolledBack(client, { rehearsal = false } = {}, body) {
  await client.query("BEGIN");
  try {
    if (rehearsal) {
      await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
      await client.query("UPDATE app.v2_deployment SET mode='rehearsal'");
    }
    return await body();
  } finally { await client.query("ROLLBACK"); }
}
async function refused(client, sql, values = []) {
  await client.query("SAVEPOINT probe");
  try { await client.query(sql, values); await client.query("RELEASE SAVEPOINT probe"); return "admitted"; }
  catch (error) { await client.query("ROLLBACK TO SAVEPOINT probe"); return error.message; }
}

test("CW-46 2367 real PostgreSQL: a RAMS record is a pilot record only on the pilot database", { timeout: 240_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-cw46r-"));
  const port = await freePort(60900, 100);
  const password = "cw46r-isolated-test-only";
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
    process.env.JOBGUARD_ENV = "pilot_no_charge";
    // As the CW-47 quote link test: the shared migrations on an isolated port, linked practice's database fence
    // retargeted as 2001 does, then marked pilot.
    const { provisionSyntheticSchema } = await import("../../packages/db/dist/demo-bootstrap.js");
    await provisionSyntheticSchema(client, "jobguard_v2_local", password);
    const parent = (await client.query("SELECT pg_get_functiondef('app.linked_practice_parent(text)'::regprocedure) AS d")).rows[0].d;
    await client.query(parent.replace("'jobguard_synthetic_demo'", "'jobguard_v2_local'"));
    await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");
    // 2068's RAMS table only exists on a V2 database (its own guard: app.job's V2 firm lock from the V2 overlay).
    // Stand in for that lock here, then apply 2002 (the plan 2068 refers to), 2068 and 2367 as the V2 schema does.
    await client.query("CREATE POLICY v2_practice_firm ON app.job AS RESTRICTIVE FOR ALL TO jobguard_runtime USING (true)");
    for (const name of ["2002_v2_work_plan.sql", "2068_v2_rams_draft.sql", "2367_v2_pilot_rams_mode.sql"]) {
      await client.query(await readFile(new URL(`../../packages/db/migrations/${name}`, import.meta.url), "utf8"));
    }
    assert.ok((await client.query("SELECT to_regprocedure('app.v2_rams_draft_mode_guard()') AS f")).rows[0].f, "2367 applied");

    await t.test("catalog: 2068's rule now names both modes, everything else unchanged; the guard runs on insert and nobody calls it", async () => {
      const check = (await client.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid='app.v2_rams_draft'::regclass AND conname='v2_rams_draft_check'")).rows[0].d;
      assert.match(check, /'synthetic_demo'.*'pilot_no_charge'/u);
      for (const part of ["rams-draft.v1", "quoteRevisionId", "planVersion", "actorMembershipId", "signedName"]) assert.match(check, new RegExp(part, "u"), part);
      const trigger = (await client.query("SELECT tgname FROM pg_trigger WHERE tgrelid='app.v2_rams_draft'::regclass AND tgname='v2_rams_draft_mode_guard'")).rows;
      assert.equal(trigger.length, 1);
      assert.equal((await client.query("SELECT has_function_privilege('jobguard_runtime','app.v2_rams_draft_mode_guard()','EXECUTE') AS ok")).rows[0].ok, false);
      assert.equal((await client.query("SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE oid='app.v2_rams_draft_mode_guard()'::regprocedure")).rows[0].o, "jobguard_migration");
      // Runtime still only reads and adds versions.
      for (const [privilege, expected] of [["SELECT", true], ["INSERT", true], ["UPDATE", false], ["DELETE", false]]) {
        assert.equal((await client.query("SELECT has_table_privilege('jobguard_runtime','app.v2_rams_draft',$1) AS ok", [privilege])).rows[0].ok, expected, privilege);
      }
    });

    const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const snapshot = (environment, revision = 1) => JSON.stringify({ version: "rams-draft.v1", environment, jobId: id(11), revision,
      documentVersion: 1, quoteRevisionId: id(21), planVersion: 1, status: "draft", sections: [], actorMembershipId: id(1),
      recordedAt: "2026-12-22T12:00:00Z", signedBy: null, signedAt: null, signedName: null });
    // The real table, with foreign keys and triggers off (replica), so only the snapshot rule decides.
    const row = async (environment, revision) => {
      await client.query("SET LOCAL session_replication_role = replica");
      try {
        return await refused(client, `INSERT INTO app.v2_rams_draft(tenant_id,job_id,command_id,revision,quote_revision_id,plan_version,request_hash,snapshot,actor_membership_id)
          VALUES ('11111111-1111-4111-8111-111111111111',$1,gen_random_uuid(),$2,$3,1,repeat('a',64),$4,$5)`, [id(11), revision, id(21), snapshot(environment, revision), id(1)]);
      } finally { await client.query("SET LOCAL session_replication_role = origin"); }
    };
    // The real guard, on a scratch copy of the snapshot column (2068's own policies and keys stay out of it).
    const guarded = async () => {
      await client.query("CREATE TEMP TABLE rams_probe ON COMMIT DROP AS SELECT snapshot FROM app.v2_rams_draft WITH NO DATA");
      await client.query("CREATE TRIGGER guard BEFORE INSERT ON rams_probe FOR EACH ROW EXECUTE FUNCTION app.v2_rams_draft_mode_guard()");
      return environment => refused(client, "INSERT INTO rams_probe(snapshot) VALUES ($1)", [snapshot(environment)]);
    };

    await t.test("the snapshot rule: either mode, nothing else", async () => {
      await rolledBack(client, {}, async () => {
        assert.equal(await row("pilot_no_charge", 1), "admitted");
        assert.equal(await row("synthetic_demo", 2), "admitted");
        for (const [bad, revision] of [["production", 3], ["", 4], ["provider_sandbox", 5]]) assert.match(await row(bad, revision), /v2_rams_draft_check/u, bad);
      });
    });

    await t.test("the pilot database keeps pilot records only, and rehearsal keeps practice records only", async () => {
      await rolledBack(client, {}, async () => {
        const insert = await guarded();
        assert.equal(await insert("pilot_no_charge"), "admitted");
        assert.match(await insert("synthetic_demo"), /RAMS_MODE_MISMATCH/u);
      });
      await rolledBack(client, { rehearsal: true }, async () => {
        const insert = await guarded();
        assert.equal(await insert("synthetic_demo"), "admitted");
        assert.match(await insert("pilot_no_charge"), /RAMS_MODE_MISMATCH/u);
      });
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    await Promise.all([admin?.end(), control?.end()]);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
