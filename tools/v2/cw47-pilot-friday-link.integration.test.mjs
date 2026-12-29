// CW-47 Friday update send (migration 2364): the saved customer's address only, one emailed link per sent update, pilot only. Uses an isolated real PostgreSQL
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

test("CW-47 2364 real PostgreSQL: a Friday update goes to the saved customer or the catcher only; one link per sent update, pilot only", { timeout: 240_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-cw47f-"));
  const port = await freePort(60800, 100);
  const password = "cw47f-isolated-test-only";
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
    // 2142's Friday update table only exists on a V2 database (its own guard: app.job's V2 firm lock from the V2 overlay).
    // Stand in for that lock here, then apply 2142 and 2364 as the V2 schema does.
    await client.query("CREATE POLICY v2_practice_firm ON app.job AS RESTRICTIVE FOR ALL TO jobguard_runtime USING (true)");
    for (const name of ["2142_v2_friday_update.sql", "2364_v2_pilot_friday_link.sql"]) {
      await client.query(await readFile(new URL(`../../packages/db/migrations/${name}`, import.meta.url), "utf8"));
    }
    assert.ok((await client.query("SELECT to_regprocedure('app.v2_pilot_issue_friday_link(uuid,uuid,uuid,text,text,text,uuid,text,uuid,uuid)') AS f")).rows[0].f, "2364 applied");

    await t.test("catalog: the recipient rule is replaced, the guard is on, runtime may call the issuer and the builder's read, only the identity role reads the customer's update", async () => {
      const execute = async (fn, role) => (await client.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, fn])).rows[0].ok;
      const owner = async fn => (await client.query("SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0].o;
      const issuer = "app.v2_pilot_issue_friday_link(uuid,uuid,uuid,text,text,text,uuid,text,uuid,uuid)", state = "app.v2_pilot_friday_link_state(uuid,uuid,text)";
      const read = "identity.v2_pilot_customer_friday(uuid,uuid,uuid,text)";
      assert.equal(await execute(issuer, "jobguard_runtime"), true);
      assert.equal(await execute(state, "jobguard_runtime"), true);
      assert.equal(await execute(read, "jobguard_identity"), true);
      assert.equal(await execute(issuer, "jobguard_identity"), false);
      assert.equal(await execute(state, "jobguard_identity"), false);
      assert.equal(await execute(read, "jobguard_runtime"), false);
      assert.equal(await execute("app.v2_pilot_friday_recipient_guard()", "jobguard_runtime"), false);
      for (const role of ["jobguard_runtime", "jobguard_identity"]) for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        assert.equal((await client.query("SELECT has_table_privilege($1,'app.v2_pilot_friday_link',$2) AS ok", [role, privilege])).rows[0].ok, false, `${role} ${privilege}`);
      }
      for (const fn of [issuer, state, read, "app.v2_pilot_friday_recipient_guard()"]) assert.equal(await owner(fn), "jobguard_migration", fn);
      assert.equal((await client.query("SELECT relrowsecurity AND relforcerowsecurity AS on FROM pg_class WHERE oid='app.v2_pilot_friday_link'::regclass")).rows[0].on, true);
      const triggers = (await client.query(`SELECT tgname FROM pg_trigger WHERE tgname IN ('v2_pilot_friday_recipient_guard','v2_pilot_friday_link_immutable') ORDER BY 1`)).rows.map(r => r.tgname);
      assert.deepEqual(triggers, ["v2_pilot_friday_link_immutable", "v2_pilot_friday_recipient_guard"]);
      const check = (await client.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='v2_friday_update_recipient_check'")).rows[0].d;
      assert.match(check, /customer@jobguard-v2\.invalid/u);
      assert.match(check, /\\\.invalid\$/u);
    });

    await t.test("rehearsal and unbound requests are refused before anything is read", async () => {
      const t1 = "11111111-1111-4111-8111-111111111111", job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d", x = "6dd8d134-3b1f-41be-91f2-0f5b2a70cb6d";
      await rolledBack(client, {}, async () => {
        assert.match(await refused(client, "SELECT app.v2_pilot_issue_friday_link($1,$2,$3,$4,$5,$6,$7,'sam@example.com',$7,NULL)", [t1, job, job, "d".repeat(64), "e".repeat(64), "x", x]), /REQUEST_BINDING_REFUSED/u);
        assert.match(await refused(client, "SELECT app.v2_pilot_friday_link_state($1,$2,$3)", [t1, job, "d".repeat(64)]), /REQUEST_BINDING_REFUSED/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_friday($1,$2,$3,$4)", [t1, job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_friday($1,$2,$3,$4)", ["22222222-2222-4222-8222-222222222222", job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
      });
      await rolledBack(client, { rehearsal: true }, async () => {
        assert.match(await refused(client, "SELECT app.v2_pilot_friday_link_state($1,$2,$3)", [t1, job, "d".repeat(64)]), /PILOT_SEND_UNAVAILABLE/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_friday($1,$2,$3,$4)", [t1, job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
      });
    });

    // Rows are written with foreign keys and triggers off (replica), then the guard and reads run with them on.
    const t1 = "11111111-1111-4111-8111-111111111111";
    const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const firmA = { digest: "a".repeat(64), member: id(1), job: id(11) }, firmB = { digest: "b".repeat(64), member: id(2), job: id(12) };
    let next = 100;
    const stubs = async () => {
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("SET LOCAL app.tenant_id = '11111111-1111-4111-8111-111111111111'");
      await client.query("CREATE OR REPLACE FUNCTION app.current_actor() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('probe.actor',true),'')::uuid $$");
      await client.query("CREATE OR REPLACE FUNCTION app.current_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '11111111-1111-4111-8111-111111111111'::uuid $$");
      await client.query("CREATE OR REPLACE FUNCTION app.lp11_policy_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '11111111-1111-4111-8111-111111111111'::uuid $$");
      await client.query(`CREATE OR REPLACE FUNCTION app.authenticate_practice_session(digest text, requested_tenant uuid DEFAULT '11111111-1111-4111-8111-111111111111'::uuid)
        RETURNS TABLE(tenant_id uuid, membership_id uuid, identity_user_id uuid) LANGUAGE sql STABLE AS $$
        SELECT requested_tenant, CASE digest WHEN '${firmA.digest}' THEN '${firmA.member}'::uuid WHEN '${firmB.digest}' THEN '${firmB.member}'::uuid END, NULL::uuid $$`);
      for (const firm of [firmA, firmB]) {
        await client.query("INSERT INTO app.job(id,tenant_id,title,practice_session_digest,practice_scenario) VALUES ($1,$2,'Probe job',$3,'home')", [firm.job, t1, firm.digest]);
      }
      // Firm A's job has a saved customer, typed with capitals as a builder might.
      const binding = id(next++), revision = id(next++), customer = id(next++);
      await client.query("INSERT INTO app.customer_revision(tenant_id,id,customer_id,revision,payload) VALUES ($1,$2,$3,1,$4)",
        [t1, revision, customer, JSON.stringify({ version: "customer.v1", name: "Sam Lee", type: "person", email: "Sam.Lee@Example.com" })]);
      await client.query(`INSERT INTO app.job_party_binding(tenant_id,id,job_id,revision,customer_id,customer_revision_id,paying_party_id,paying_party_revision_id,site_id,site_revision_id,provenance)
        VALUES ($1,$2,$3,1,$4,$5,$4,$5,$4,$5,'entered')`, [t1, binding, firmA.job, customer, revision]);
      await client.query("INSERT INTO app.job_party_current(tenant_id,job_id,binding_id) VALUES ($1,$2,$3)", [t1, firmA.job, binding]);
    };
    /** One sent update and one emailed link to it on firm A's job; optionally withdrawn. */
    const sent = async ({ ago = "1 hour", withdrawn = false, linked = true } = {}) => {
      const command = id(next++), grant = id(next++), outboxId = id(next++);
      const sequence = next++;
      await client.query(`INSERT INTO app.v2_friday_update(tenant_id,job_id,command_id,week,sequence,content_version,action,content,content_hash,recipient,actor_membership_id,request_hash,client_created_at,sent_at,sent_by,catcher_message)
        VALUES ($1,$2,$3,'2026-12-21',$4,$4,'send','{"schema":"friday-content.v1","thisWeek":["Tiled"],"nextWeek":[],"photos":[]}',repeat('c',64),'sam.lee@example.com',$5,repeat('c',64),now(),now(),$5,'Tiled')`,
        [t1, firmA.job, command, sequence, firmA.member]);
      if (!linked) return { command };
      await client.query(`INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,content_hash,immutable_content,
        aggregate_revision,policy_version,authorization_expires_at,status,recipient) VALUES ($1,$2,$3,'brevo_customer_link',$4,'customer_portal.signin.send',repeat('c',64),'{}',1,'customer-link.pilot.v1',now()+interval '1 day','succeeded','sam.lee@example.com')`,
        [outboxId, t1, id(next++), `probe-${outboxId}`]);
      await client.query(`INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,customer_revision_id,token_digest,
        issuer_membership_id,outbox_id,issued_at,expires_at,revoked_at) VALUES ($1,$2,$3,$4,$3,$3,$3,$5,$6,$7,now()-$8::interval,now()-$8::interval+interval '30 days',
        CASE WHEN $9 THEN now() END)`, [t1, grant, id(9), firmA.job, grant.replaceAll("-", "").repeat(2), firmA.member, outboxId, ago, withdrawn]);
      // The first send's id is the update's own command id.
      await client.query(`INSERT INTO app.v2_pilot_friday_link(tenant_id,grant_id,job_id,command_id,week,content_hash,send_id,firm_digest)
        VALUES ($1,$2,$3,$4,'2026-12-21',repeat('c',64),$4,$5)`, [t1, grant, firmA.job, command, firmA.digest]);
      return { command, grant };
    };

    await t.test("the recipient: the job's saved customer email (as saved, lower case) or the catcher; nothing else, and only the catcher in rehearsal", async () => {
      const probe = async (job, recipient) => refused(client, "INSERT INTO fu_probe(tenant_id,job_id,recipient) VALUES ($1,$2,$3)", [t1, job, recipient]);
      const prepare = async () => {
        await stubs();
        await client.query("SET LOCAL session_replication_role = origin");
        // The real guard, on a scratch copy of the update's columns (2142's own triggers stay out of it).
        await client.query("CREATE TEMP TABLE fu_probe ON COMMIT DROP AS SELECT tenant_id, job_id, recipient FROM app.v2_friday_update WITH NO DATA");
        await client.query("CREATE TRIGGER guard BEFORE INSERT ON fu_probe FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_friday_recipient_guard()");
      };
      await rolledBack(client, {}, async () => {
        await prepare();
        assert.equal(await probe(firmA.job, "sam.lee@example.com"), "admitted", "the saved customer");
        assert.equal(await probe(firmA.job, "customer@jobguard-v2.invalid"), "admitted", "the catcher");
        assert.match(await probe(firmA.job, "someone@else.example.com"), /PILOT_SEND_UNAVAILABLE/u, "any other address");
        assert.match(await probe(firmB.job, "sam.lee@example.com"), /PILOT_SEND_UNAVAILABLE/u, "another job's customer");
      });
      await rolledBack(client, { rehearsal: true }, async () => {
        await prepare();
        assert.match(await probe(firmA.job, "sam.lee@example.com"), /PILOT_SEND_UNAVAILABLE/u, "rehearsal: no real address");
        assert.equal(await probe(firmA.job, "customer@jobguard-v2.invalid"), "admitted", "rehearsal keeps the catcher");
      });
      // The table's own rule: a real-looking, lower-case address or the catcher.
      await rolledBack(client, {}, async () => {
        await stubs();
        const row = async recipient => refused(client, `INSERT INTO app.v2_friday_update(tenant_id,job_id,command_id,week,sequence,content_version,action,content,content_hash,recipient,actor_membership_id,request_hash,client_created_at)
          VALUES ($1,$2,gen_random_uuid(),'2026-12-21',$3,1,'prepare','{"schema":"friday-content.v1","thisWeek":[],"nextWeek":[],"photos":[]}',repeat('c',64),$4,$5,repeat('c',64),now())`, [t1, firmA.job, next++, recipient, firmA.member]);
        assert.equal(await row("sam.lee@example.com"), "admitted");
        for (const bad of ["Sam.Lee@example.com", "someone@practice.invalid", "not an address"]) assert.match(await row(bad), /recipient_check/u, bad);
      });
    });

    await t.test("outside review A9.1: once a newer update is sent, an older one never gets a new link, so the newer link stays", async () => {
      const issue = async command => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firmA.member]);
        await client.query("SAVEPOINT issue");
        try {
          const customer = (await client.query("SELECT b.customer_id FROM app.job_party_current c JOIN app.job_party_binding b ON b.id=c.binding_id WHERE c.job_id=$1", [firmA.job])).rows[0].customer_id;
          await client.query("SELECT app.v2_pilot_issue_friday_link($1,$2,$3,$4,$5,$6,$7,'Sam.Lee@example.com',$7,NULL)", [t1, firmA.job, customer, firmA.digest, "f".repeat(64),
            `customer-friday-signin-reference.v1:${t1}/${firmA.job}/${customer}/${command}/${"n".repeat(43)}`, command]);
          await client.query("RELEASE SAVEPOINT issue");
          return "issued";
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT issue"); return error.message; }
      };
      const grants = async () => (await client.query(`SELECT (SELECT count(*) FROM app.customer_portal_grant)::int AS grants,
        (SELECT count(*) FROM app.customer_portal_grant WHERE revoked_at IS NOT NULL)::int AS revoked, (SELECT count(*) FROM app.action_outbox)::int AS outbox`)).rows[0];
      await rolledBack(client, {}, async () => {
        await stubs();
        // A real, current owner whose session names their own identity user, on their own live job.
        await client.query(`CREATE OR REPLACE FUNCTION app.authenticate_practice_session(digest text, requested_tenant uuid DEFAULT '11111111-1111-4111-8111-111111111111'::uuid)
          RETURNS TABLE(tenant_id uuid, membership_id uuid, identity_user_id uuid) LANGUAGE sql STABLE AS $$
          SELECT requested_tenant, CASE digest WHEN '${firmA.digest}' THEN '${firmA.member}'::uuid END, '${id(41)}'::uuid $$`);
        await client.query("INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES ($1,$2,$3,$4,'owner')", [t1, firmA.member, id(43), id(41)]);
        await client.query("UPDATE app.job SET status='live', provenance='system_generated_quote' WHERE tenant_id=$1 AND id=$2", [t1, firmA.job]);
        // Tab A still shows the older update's withdrawn link; tab B then sent a newer update, and its link is live.
        const older = await sent({ ago: "3 hours", withdrawn: true });
        const newer = await sent({ ago: "2 hours" });
        await client.query("SET LOCAL session_replication_role = origin");
        const before = await grants();
        // Tab A's "Send a new link" (or a delayed replay of it), long after the one-minute limit, is refused.
        assert.match(await issue(older.command), /FRIDAY_CHANGED/u, "an update a newer sent update replaced");
        assert.deepEqual(await grants(), before, "the newer link is not revoked and nothing is written");
        assert.equal((await client.query("SELECT revoked_at FROM app.customer_portal_grant WHERE id=$1", [newer.grant])).rows[0].revoked_at, null);
        // Positive control: the newest update passes the same check and stops at its own live link.
        assert.match(await issue(newer.command), /FRIDAY_LINK_ALREADY_SENT/u);
      });
    });

    // Outside review BA13 (as 2391 for the quote): the address the builder confirmed is checked under the binding lock;
    // the original request replayed after a withdrawal and past the minute sends nothing; a new link is its own send naming
    // the ended link. The real issuer runs to a new link (main's grant-currency and audit helpers answer as for a real job).
    await t.test("outside review BA13: a changed address or a replayed Send sends nothing; a new link names the ended one", async () => {
      const customerOf = async () => (await client.query("SELECT b.customer_id FROM app.job_party_current c JOIN app.job_party_binding b ON b.id=c.binding_id WHERE c.job_id=$1", [firmA.job])).rows[0].customer_id;
      const issue = async ({ command, expected = "sam.lee@example.com", send = command, replaces = null }) => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firmA.member]);
        await client.query("SAVEPOINT issue");
        try {
          const customer = await customerOf();
          await client.query("SELECT app.v2_pilot_issue_friday_link($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [t1, firmA.job, customer, firmA.digest, "f".repeat(64),
            `customer-friday-signin-reference.v1:${t1}/${firmA.job}/${customer}/${command}/${"n".repeat(43)}`, command, expected, send, replaces]);
          await client.query("RELEASE SAVEPOINT issue");
          return "issued";
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT issue"); return error.message; }
      };
      const written = async () => (await client.query(`SELECT (SELECT count(*) FROM app.customer_portal_grant)::int AS grants,
        (SELECT count(*) FROM app.action_outbox)::int AS outbox, (SELECT count(*) FROM app.v2_pilot_friday_link)::int AS links`)).rows[0];
      await rolledBack(client, {}, async () => {
        await stubs();
        await client.query(`CREATE OR REPLACE FUNCTION app.authenticate_practice_session(digest text, requested_tenant uuid DEFAULT '11111111-1111-4111-8111-111111111111'::uuid)
          RETURNS TABLE(tenant_id uuid, membership_id uuid, identity_user_id uuid) LANGUAGE sql STABLE AS $$
          SELECT requested_tenant, CASE digest WHEN '${firmA.digest}' THEN '${firmA.member}'::uuid END, '${id(41)}'::uuid $$`);
        await client.query("INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES ($1,$2,$3,$4,'owner')", [t1, firmA.member, id(43), id(41)]);
        await client.query("UPDATE app.job SET status='live', provenance='system_generated_quote' WHERE tenant_id=$1 AND id=$2", [t1, firmA.job]);
        await client.query("CREATE OR REPLACE FUNCTION app.customer_portal_current(g app.customer_portal_grant) RETURNS boolean LANGUAGE sql AS $$ SELECT g.revoked_at IS NULL $$");
        await client.query("CREATE OR REPLACE FUNCTION app.customer_portal_audit(t uuid,subject uuid,kind text) RETURNS void LANGUAGE sql AS $$ SELECT $$");
        // The update was sent and its link emailed ten minutes ago (past the minute), then withdrawn.
        const first = await sent({ ago: "10 minutes", withdrawn: true });
        await client.query("SET LOCAL session_replication_role = origin");
        const before = await written();
        // BA13-1: the builder confirmed another address than the one now saved: nothing is written.
        assert.match(await issue({ command: first.command, expected: "old.address@example.com", send: id(800), replaces: first.grant }), /FRIDAY_CHANGED/u);
        assert.match(await issue({ command: first.command, expected: null, send: id(800), replaces: first.grant }), /FRIDAY_CHANGED/u);
        // BA13-2: the original request replayed (its send id is the update's command id): refused before any write.
        assert.match(await issue({ command: first.command }), /FRIDAY_LINK_ALREADY_SENT/u);
        // A new send id that names nothing: the update's link ended, so nothing is sent.
        assert.match(await issue({ command: first.command, send: id(801) }), /FRIDAY_LINK_ENDED/u);
        // Naming some other link: refused.
        assert.match(await issue({ command: first.command, send: id(801), replaces: id(999) }), /FRIDAY_CHANGED/u);
        assert.deepEqual(await written(), before, "every refusal above writes no grant, outbox row or link");
        // The builder's "Send a new link": its own send id, naming the ended link. (Fixture rows have no real account, so
        // this one write runs with foreign keys off; the issuer's checks and writes are unchanged.)
        await client.query("SET LOCAL session_replication_role = replica");
        assert.equal(await issue({ command: first.command, send: id(802), replaces: first.grant }), "issued");
        await client.query("SET LOCAL session_replication_role = origin");
        const after = await written();
        assert.deepEqual(after, { grants: before.grants + 1, outbox: before.outbox + 1, links: before.links + 1 });
        assert.deepEqual((await client.query("SELECT send_id::text AS s, replaces_grant_id::text AS r, firm_digest AS f FROM app.v2_pilot_friday_link WHERE send_id=$1", [id(802)])).rows,
          [{ s: id(802), r: first.grant, f: firmA.digest }]);
        assert.equal((await client.query("SELECT recipient FROM app.action_outbox o JOIN app.customer_portal_grant g ON g.outbox_id=o.id JOIN app.v2_pilot_friday_link l ON l.grant_id=g.id WHERE l.send_id=$1", [id(802)])).rows[0].recipient, "sam.lee@example.com");
        // That new link's request replayed, or the same send id for another update: nothing more.
        assert.match(await issue({ command: first.command, send: id(802), replaces: first.grant }), /FRIDAY_LINK_ALREADY_SENT/u);
        await client.query("SET LOCAL session_replication_role = replica");
        const other = await sent({ ago: "5 minutes", linked: false });
        await client.query("SET LOCAL session_replication_role = origin");
        assert.match(await issue({ command: other.command, send: id(802) }), /COMMAND_CONFLICT/u);
        assert.deepEqual(await written(), after, "nothing more was written");
      });
    });

    await t.test("the builder's read: the newest Friday link on their own job; another firm can't read it; the binding can't change", async () => {
      const state = async (firm, job) => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firm.member]);
        await client.query("SAVEPOINT state");
        try {
          const row = (await client.query("SELECT app.v2_pilot_friday_link_state($1,$2,$3) AS s", [t1, job, firm.digest])).rows[0].s;
          await client.query("RELEASE SAVEPOINT state");
          return row;
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT state"); return error.message; }
      };
      await rolledBack(client, {}, async () => {
        await stubs();
        assert.equal(await state(firmA, firmA.job), null);
        await sent({ ago: "2 hours", withdrawn: true });
        const newest = await sent({ ago: "1 hour" });
        assert.deepEqual(await state(firmA, firmA.job).then(s => [s.linkId, s.commandId, s.week, s.revoked, s.status]),
          [newest.grant, newest.command, "2026-12-21", false, "succeeded"]);
        assert.match(await state(firmB, firmA.job), /REQUEST_BINDING_REFUSED/u);
        assert.equal(await state(firmB, firmB.job), null);
        await client.query("SET LOCAL session_replication_role = origin");
        assert.match(await refused(client, "UPDATE app.v2_pilot_friday_link SET week='2026-12-28' WHERE grant_id=$1", [newest.grant]), /PILOT_FRIDAY_LINK_IMMUTABLE/u);
        assert.match(await refused(client, "DELETE FROM app.v2_pilot_friday_link WHERE grant_id=$1", [newest.grant]), /PILOT_FRIDAY_LINK_IMMUTABLE/u);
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
