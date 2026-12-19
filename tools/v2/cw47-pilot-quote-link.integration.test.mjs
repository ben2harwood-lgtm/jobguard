// CW-47 (migration 2348): the pilot's one real customer send. Uses an isolated real PostgreSQL cluster; it never
// touches the launcher's rehearsal database. Every probe runs in a transaction that rolls back.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { provisionPilot } from "./pilot-bootstrap.mjs";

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

test("CW-47 2348 real PostgreSQL: one real adapter, pilot only; emailed links last 30 days and reopen", { timeout: 240_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-cw47-"));
  const port = await freePort(60600, 100);
  const password = "cw47-isolated-test-only";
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

    await t.test("catalog: runtime may call the issuer and the Send screen's read only; replaced routines keep their owners", async () => {
      const owner0 = async fn => (await client.query("SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0].o;
      const execute = async (fn, role) => (await client.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, fn])).rows[0].ok;
      assert.equal(await execute("app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text)", "jobguard_runtime"), true);
      assert.equal(await execute("app.v2_pilot_quote_link_state(uuid,uuid,text)", "jobguard_runtime"), true);
      // CW-31: the customer's page reads its extra facts as the identity role, as customer_portal_quote; runtime can't.
      assert.equal(await execute("identity.v2_pilot_customer_quote_facts(uuid,uuid,uuid,text)", "jobguard_identity"), true);
      assert.equal(await execute("identity.v2_pilot_customer_quote_facts(uuid,uuid,uuid,text)", "jobguard_runtime"), false);
      assert.equal((await owner0("identity.v2_pilot_customer_quote_facts(uuid,uuid,uuid,text)")), "jobguard_migration");
      for (const fn of ["app.v2_pilot_emailed_grant(app.customer_portal_grant)", "app.v2_pilot_real_adapter_guard()", "app.v2_pilot_grant_life_guard()", "app.v2_pilot_one_session_guard()"]) {
        assert.equal(await execute(fn, "jobguard_runtime"), false, fn);
      }
      const owner = async fn => (await client.query("SELECT pg_get_userbyid(proowner) AS o, prosrc FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0];
      const scope = await owner("app.lp11_open_customer_scope(uuid,uuid,uuid,text,text,uuid)");
      assert.equal(scope.o, "jobguard_session_lookup");
      assert.match(scope.prosrc, /rowdata\.consumed_at IS NULL OR app\.v2_pilot_emailed_grant\(rowdata\)/u);
      const use = await owner("identity.customer_portal_use(uuid,uuid,uuid,text,text,text)");
      assert.equal(use.o, "jobguard_migration");
      assert.match(use.prosrc, /g\.consumed_at IS NOT NULL AND NOT app\.v2_pilot_emailed_grant\(g\)/u);
      const triggers = (await client.query(`SELECT tgname FROM pg_trigger WHERE tgname IN ('v2_pilot_real_adapter_guard','v2_pilot_grant_life_guard','v2_pilot_one_session_guard') ORDER BY 1`)).rows.map(r => r.tgname);
      assert.deepEqual(triggers, ["v2_pilot_grant_life_guard", "v2_pilot_one_session_guard", "v2_pilot_real_adapter_guard"]);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conname='customer_portal_session_tenant_id_grant_id_key'")).rows[0].n, 0);
    });

    // The real outbox guard, attached to a scratch copy of the outbox's columns.
    const outbox = async (rows, options) => rolledBack(client, options, async () => {
      await client.query("CREATE TEMP TABLE outbox_probe ON COMMIT DROP AS SELECT adapter, policy_version, action_type, recipient FROM app.action_outbox WITH NO DATA");
      await client.query("CREATE TRIGGER guard BEFORE INSERT ON outbox_probe FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_real_adapter_guard()");
      const results = [];
      for (const [adapter, policy, actionType, recipient] of rows) {
        results.push(await refused(client, `INSERT INTO outbox_probe(adapter,policy_version,action_type,recipient) VALUES ($1,$2,$3,$4)`, [adapter, policy, actionType, recipient]));
      }
      return results.map(r => r === "admitted" ? r : r.includes("PILOT_SEND_UNAVAILABLE") ? "refused" : r);
    });
    const link = ["brevo_customer_link", "customer-link.pilot.v1", "customer_portal.signin.send", "sam@example.com"];

    await t.test("the outbox holds the real adapter only in the pilot, for the customer link, to a real address", async () => {
      assert.deepEqual(await outbox([
        link,
        ["brevo_customer_link", "customer-link.pilot.v1", "customer_portal.signin.send", "customer@jobguard-v2.invalid"],
        ["brevo_customer_link", "customer-signin.synthetic.v1", "customer_portal.signin.send", "sam@example.com"],
        ["brevo_customer_link", "customer-link.pilot.v1", "friday_update.send", "sam@example.com"],
        ["brevo_customer_link", "customer-link.pilot.v1", "customer_portal.signin.send", null],
        ["smtp_anything", "customer-link.pilot.v1", "customer_portal.signin.send", "sam@example.com"],
        ["fake_email", "customer-signin.synthetic.v1", "customer_portal.signin.send", "customer@jobguard-v2.invalid"],
      ]), ["admitted", "refused", "refused", "refused", "refused", "refused", "admitted"]);
      const check = (await client.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='action_outbox_adapter_check'")).rows[0].d;
      assert.match(check, /fake_%.*brevo_customer_link/u);
    });

    await t.test("rehearsal never holds the real adapter: practice sends stay fake and caught locally", async () => {
      assert.deepEqual(await outbox([link, ["fake_email", "customer-signin.synthetic.v1", "customer_portal.signin.send", "customer@jobguard-v2.invalid"]], { rehearsal: true }),
        ["refused", "admitted"]);
    });

    await t.test("only a pilot link lasts 30 days; every other link keeps 10 minutes", async () => {
      const emailed = (life, options) => rolledBack(client, options, async () => (await client.query(
        `SELECT app.v2_pilot_emailed_grant(jsonb_populate_record(NULL::app.customer_portal_grant,
          jsonb_build_object('issued_at', now(), 'expires_at', now() + $1::interval))) AS ok`, [life])).rows[0].ok);
      assert.equal(await emailed("30 days"), true);
      assert.equal(await emailed("10 minutes"), false);
      assert.equal(await emailed("30 days", { rehearsal: true }), false);
      const check = (await client.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='customer_portal_grant_check'")).rows[0].d;
      assert.match(check, /00:10:00.*30 days/u);
    });

    await t.test("the issuer, the Send screen's read and the customer page's facts refuse a request not bound to its own session", async () => {
      const t1 = "11111111-1111-4111-8111-111111111111", job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d";
      await rolledBack(client, {}, async () => {
        assert.match(await refused(client, "SELECT app.v2_pilot_issue_customer_link($1,$2,$3,$4,$5,$6)",
          [t1, job, job, "d".repeat(64), "e".repeat(64), "x"]), /REQUEST_BINDING_REFUSED/u);
        assert.match(await refused(client, "SELECT app.v2_pilot_quote_link_state($1,$2,$3)", [t1, job, "d".repeat(64)]), /REQUEST_BINDING_REFUSED/u);
      });
      await rolledBack(client, { rehearsal: true }, async () => {
        assert.match(await refused(client, "SELECT app.v2_pilot_quote_link_state($1,$2,$3)", [t1, job, "d".repeat(64)]), /PILOT_SEND_UNAVAILABLE/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_quote_facts($1,$2,$3,$4)", [t1, job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
      });
      // CW-31: the customer's page facts need this customer's live session for this job.
      await rolledBack(client, {}, async () => {
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_quote_facts($1,$2,$3,$4)", [t1, job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_quote_facts($1,$2,$3,$4)", ["22222222-2222-4222-8222-222222222222", job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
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
