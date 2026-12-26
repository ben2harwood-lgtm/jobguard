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
    process.env.JOBGUARD_ENV = "pilot_no_charge";
    // As the identity-marker test: the shared migrations on an isolated port (provisionPilot needs the launcher's own
    // port and data directory), with linked practice's database fence retargeted as 2001 does, then marked pilot.
    const { provisionSyntheticSchema } = await import("../../packages/db/dist/demo-bootstrap.js");
    await provisionSyntheticSchema(client, "jobguard_v2_local", password);
    const parent = (await client.query("SELECT pg_get_functiondef('app.linked_practice_parent(text)'::regprocedure) AS d")).rows[0].d;
    await client.query(parent.replace("'jobguard_synthetic_demo'", "'jobguard_v2_local'"));
    await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");

    await t.test("catalog: runtime may call the issuer and the Send screen's read only; replaced routines keep their owners", async () => {
      const owner0 = async fn => (await client.query("SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0].o;
      const execute = async (fn, role) => (await client.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, fn])).rows[0].ok;
      assert.equal(await execute("app.v2_pilot_issue_customer_link(uuid,uuid,uuid,text,text,text)", "jobguard_runtime"), true);
      assert.equal(await execute("app.v2_pilot_quote_link_state(uuid,uuid,text)", "jobguard_runtime"), true);
      assert.equal(await execute("app.v2_pilot_withdraw_customer_link(uuid,uuid,text,uuid)", "jobguard_runtime"), true);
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

    // Planner 21 Dec: a withdraw names ONE link, so a retry that arrives after a newer send can't cancel the newer link.
    // Who is asking is stubbed inside the rolled-back transaction (the bound request and the practice session lookup,
    // which need a signed-in linked session); the firm lock under test is real: the job must belong to the asking
    // builder's own session. Foreign keys are skipped so the probe can hold bare grant rows.
    await t.test("withdraw ends only the named link: a late retry can't cancel a newer link, and another firm can't withdraw", async () => {
      const t1 = "11111111-1111-4111-8111-111111111111";
      const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const firmA = { digest: "a".repeat(64), member: id(1), job: id(11) }, firmB = { digest: "b".repeat(64), member: id(2), job: id(12) };
      const stubs = async () => {
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("SET LOCAL app.tenant_id = '11111111-1111-4111-8111-111111111111'");
        await client.query("CREATE OR REPLACE FUNCTION app.current_actor() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('probe.actor',true),'')::uuid $$");
        await client.query("CREATE OR REPLACE FUNCTION app.current_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '11111111-1111-4111-8111-111111111111'::uuid $$");
        // The row policies' bound tenant (the routine runs as its owner, which row security still applies to).
        await client.query("CREATE OR REPLACE FUNCTION app.lp11_policy_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '11111111-1111-4111-8111-111111111111'::uuid $$");
        await client.query(`CREATE OR REPLACE FUNCTION app.authenticate_practice_session(digest text, requested_tenant uuid DEFAULT '11111111-1111-4111-8111-111111111111'::uuid)
          RETURNS TABLE(tenant_id uuid, membership_id uuid, identity_user_id uuid) LANGUAGE sql STABLE AS $$
          SELECT requested_tenant, CASE digest WHEN '${firmA.digest}' THEN '${firmA.member}'::uuid WHEN '${firmB.digest}' THEN '${firmB.member}'::uuid END, NULL::uuid $$`);
        await client.query("CREATE TEMP TABLE audit_probe(subject uuid, action text) ON COMMIT DROP");
        await client.query("GRANT INSERT, SELECT ON audit_probe TO PUBLIC"); // the replaced routine keeps its owner
        await client.query("CREATE OR REPLACE FUNCTION app.customer_portal_audit(t uuid, subject uuid, kind text) RETURNS void LANGUAGE sql AS $$ INSERT INTO audit_probe VALUES (subject, kind) $$");
        for (const firm of [firmA, firmB]) {
          await client.query("INSERT INTO app.job(id,tenant_id,title,practice_session_digest,practice_scenario) VALUES ($1,$2,'Probe job',$3,'home')", [firm.job, t1, firm.digest]);
        }
      };
      let next = 100;
      const send = async (job, { adapter = "brevo_customer_link", expires = "30 days" } = {}) => {
        const grant = id(next++), outboxId = id(next++);
        await client.query(`INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,content_hash,immutable_content,
          aggregate_revision,policy_version,authorization_expires_at,status) VALUES ($1,$2,$3,$4,$5,'customer_portal.signin.send',repeat('c',64),'{}',1,'customer-link.pilot.v1',now()+interval '1 day','succeeded')`,
          [outboxId, t1, id(next++), adapter, `probe-${outboxId}`]);
        await client.query(`INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,customer_revision_id,token_digest,
          issuer_membership_id,outbox_id,issued_at,expires_at) VALUES ($1,$2,$3,$4,$3,$3,$3,$5,$6,$7,now()+$8::interval-interval '30 days',now()+$8::interval)`,
          [t1, grant, id(next++), job, grant.replaceAll("-", "").repeat(2), firmA.member, outboxId, expires]);
        return grant;
      };
      const withdraw = async (firm, job, grant) => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firm.member]);
        await client.query("SAVEPOINT withdraw");
        try {
          const answer = (await client.query("SELECT app.v2_pilot_withdraw_customer_link($1,$2,$3,$4) AS r", [t1, job, firm.digest, grant])).rows[0].r;
          await client.query("RELEASE SAVEPOINT withdraw");
          return answer;
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT withdraw"); return error.message; }
      };
      const live = async grant => (await client.query("SELECT revoked_at IS NULL AS live FROM app.customer_portal_grant WHERE id=$1", [grant])).rows[0].live;
      await rolledBack(client, {}, async () => {
        await stubs();
        const first = await send(firmA.job);
        assert.equal(await withdraw(firmA, firmA.job, first), "withdrawn");
        assert.equal(await live(first), false);
        const second = await send(firmA.job);
        assert.equal(await withdraw(firmA, firmA.job, first), "already_ended", "the replayed first withdraw is a no-op");
        assert.equal(await live(second), true, "the newer link stays live");
        assert.deepEqual((await client.query("SELECT subject::text, action FROM audit_probe")).rows, [{ subject: first, action: "revoked" }]);
        // Another firm's builder: refused on the other firm's job, and the link isn't found from their own job.
        assert.match(await withdraw(firmB, firmA.job, second), /REQUEST_BINDING_REFUSED/u);
        assert.match(await withdraw(firmB, firmB.job, second), /CUSTOMER_LINK_NOT_FOUND/u);
        assert.equal(await live(second), true);
        // Only the pilot's own emailed links; an expired link has already ended.
        assert.match(await withdraw(firmA, firmA.job, await send(firmA.job, { adapter: "fake_email" })), /CUSTOMER_LINK_NOT_FOUND/u);
        assert.equal(await withdraw(firmA, firmA.job, await send(firmA.job, { expires: "-1 second" })), "already_ended");
        assert.equal(await withdraw(firmA, firmA.job, second), "withdrawn");
      });
      await rolledBack(client, { rehearsal: true }, async () => {
        assert.match(await refused(client, "SELECT app.v2_pilot_withdraw_customer_link($1,$2,$3,$4)", [t1, firmA.job, firmA.digest, id(1)]), /PILOT_SEND_UNAVAILABLE/u);
      });
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    // pg-pool's end() resolves once its clients are removed, before their sockets have closed; the server stop that
    // follows can then terminate one ("administrator command"). That is teardown, not a test result (as the P1b test).
    for (const pool of [admin, control]) pool?.on("error", () => undefined);
    await Promise.all([admin?.end(), control?.end()]);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
