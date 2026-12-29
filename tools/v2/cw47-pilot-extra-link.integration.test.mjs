// CW-47 extras send (migration 2365): one emailed link per extra revision, pilot only. Uses an isolated real PostgreSQL
// cluster; it never touches the launcher's rehearsal database. Every probe runs in a transaction that rolls back.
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

test("CW-47 2365 real PostgreSQL: an extra link agrees to its own extra revision only, pilot only", { timeout: 240_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-cw47x-"));
  const port = await freePort(60700, 100);
  const password = "cw47x-isolated-test-only";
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

    await t.test("catalog: runtime may call the issuer and the builder's read; only the identity role reads the customer's extra; nobody else touches the binding", async () => {
      const execute = async (fn, role) => (await client.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, fn])).rows[0].ok;
      const owner = async fn => (await client.query("SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0].o;
      const issuer = "app.v2_pilot_issue_extra_link(uuid,uuid,uuid,text,text,text,uuid,integer,bigint,text,uuid,uuid)", state = "app.v2_pilot_extra_link_state(uuid,uuid,text)";
      const read = "identity.v2_pilot_customer_extra(uuid,uuid,uuid,text)";
      assert.equal(await execute(issuer, "jobguard_runtime"), true);
      assert.equal(await execute(state, "jobguard_runtime"), true);
      assert.equal(await execute(read, "jobguard_identity"), true);
      for (const role of ["jobguard_runtime", "jobguard_identity"]) {
        if (role !== "jobguard_runtime") { assert.equal(await execute(issuer, role), false); assert.equal(await execute(state, role), false); }
        if (role !== "jobguard_identity") assert.equal(await execute(read, role), false);
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          assert.equal((await client.query("SELECT has_table_privilege($1,'app.v2_pilot_extra_link',$2) AS ok", [role, privilege])).rows[0].ok, false, `${role} ${privilege}`);
        }
      }
      for (const fn of [issuer, state, read]) assert.equal(await owner(fn), "jobguard_migration", fn);
      assert.equal(await execute("app.v2_pilot_extra_link_approval_guard()", "jobguard_runtime"), false);
      const rls = (await client.query("SELECT relrowsecurity AND relforcerowsecurity AS on FROM pg_class WHERE oid='app.v2_pilot_extra_link'::regclass")).rows[0].on;
      assert.equal(rls, true);
      const triggers = (await client.query(`SELECT tgname FROM pg_trigger WHERE tgname IN ('v2_pilot_extra_link_approval_guard','v2_pilot_extra_link_immutable') ORDER BY 1`)).rows.map(r => r.tgname);
      assert.deepEqual(triggers, ["v2_pilot_extra_link_approval_guard", "v2_pilot_extra_link_immutable"]);
      // main's customer approval routine is not replaced.
      assert.doesNotMatch((await client.query("SELECT prosrc FROM pg_proc WHERE oid='identity.customer_variation(uuid,uuid,uuid,text,jsonb)'::regprocedure")).rows[0].prosrc, /v2_pilot/u);
    });

    await t.test("rehearsal and unbound requests are refused before anything is read", async () => {
      const t1 = "11111111-1111-4111-8111-111111111111", job = "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d", x = "6dd8d134-3b1f-41be-91f2-0f5b2a70cb6d";
      await rolledBack(client, {}, async () => {
        assert.match(await refused(client, "SELECT app.v2_pilot_issue_extra_link($1,$2,$3,$4,$5,$6,$7,1,0,$8,$7,NULL)", [t1, job, job, "d".repeat(64), "e".repeat(64), "x", x, "sam@example.com"]), /REQUEST_BINDING_REFUSED/u);
        assert.match(await refused(client, "SELECT app.v2_pilot_extra_link_state($1,$2,$3)", [t1, job, "d".repeat(64)]), /REQUEST_BINDING_REFUSED/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_extra($1,$2,$3,$4)", [t1, job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_extra($1,$2,$3,$4)", ["22222222-2222-4222-8222-222222222222", job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
      });
      await rolledBack(client, { rehearsal: true }, async () => {
        assert.match(await refused(client, "SELECT app.v2_pilot_extra_link_state($1,$2,$3)", [t1, job, "d".repeat(64)]), /PILOT_SEND_UNAVAILABLE/u);
        assert.match(await refused(client, "SELECT identity.v2_pilot_customer_extra($1,$2,$3,$4)", [t1, job, job, "d".repeat(64)]), /CUSTOMER_REFUSED/u);
      });
    });

    // Rows are written with foreign keys and triggers off (replica), then the guard and reads run with them on.
    const t1 = "11111111-1111-4111-8111-111111111111";
    const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const firmA = { digest: "a".repeat(64), member: id(1), job: id(11) }, firmB = { digest: "b".repeat(64), member: id(2), job: id(12) };
    const extraOne = { variation: id(21), revision: id(31) }, extraOneNewer = { variation: id(21), revision: id(32) }, extraTwo = { variation: id(22), revision: id(33) };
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
    };
    /** One emailed link for one extra revision on firm A's job; optionally opened (a customer session) and withdrawn. */
    const link = async (extra, { revision = 1, ago = "1 hour", withdrawn = false, opened = false, command = id(next++), recipient = null } = {}) => {
      const grant = id(next++), outboxId = id(next++), session = id(next++);
      await client.query(`INSERT INTO app.action_outbox(id,tenant_id,authorization_id,adapter,provider_effect_key,action_type,content_hash,immutable_content,
        aggregate_revision,policy_version,authorization_expires_at,status,recipient) VALUES ($1,$2,$3,'brevo_customer_link',$4,'customer_portal.signin.send',repeat('c',64),'{}',1,'customer-link.pilot.v1',now()+interval '1 day','succeeded',$5)`,
        [outboxId, t1, id(next++), `probe-${outboxId}`, recipient]);
      await client.query(`INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,customer_revision_id,token_digest,
        issuer_membership_id,outbox_id,issued_at,expires_at,revoked_at) VALUES ($1,$2,$3,$4,$3,$3,$3,$5,$6,$7,now()-$8::interval,now()-$8::interval+interval '30 days',
        CASE WHEN $9 THEN now() END)`, [t1, grant, id(9), firmA.job, grant.replaceAll("-", "").repeat(2), firmA.member, outboxId, ago, withdrawn]);
      await client.query(`INSERT INTO app.v2_pilot_extra_link(tenant_id,grant_id,job_id,variation_id,revision_id,revision,content_hash,signed_delta_pence,vat_charged,vat_pence,total_pence,
        command_id,firm_digest) VALUES ($1,$2,$3,$4,$5,$6,repeat('d',64),8500,true,1700,10200,$7,$8)`, [t1, grant, firmA.job, extra.variation, extra.revision, revision, command, firmA.digest]);
      if (opened) await client.query(`INSERT INTO app.customer_portal_session(tenant_id,id,job_id,customer_id,grant_id,token_digest,issued_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,now(),now()+interval '1 hour')`, [t1, session, firmA.job, id(9), grant, session.replaceAll("-", "").repeat(2)]);
      return { grant, session };
    };
    /** main's customer approval writes its provenance row (approval id + customer session) before the approval itself. */
    const approve = async (session, revisionId, method = "customer_authenticated") => {
      const approval = id(next++);
      await client.query("SET LOCAL session_replication_role = replica");
      if (session) await client.query("INSERT INTO app.customer_variation_approval(tenant_id,variation_approval_id,customer_session_id,customer_command_hash) VALUES ($1,$2,$3,repeat('e',64))", [t1, approval, session]);
      await client.query("SET LOCAL session_replication_role = origin");
      return refused(client, "INSERT INTO va_probe(id,tenant_id,revision_id,method) VALUES ($1,$2,$3,$4)", [approval, t1, revisionId, method]);
    };

    await t.test("a session from an extra link agrees to that exact revision only; other sessions and the builder are untouched", async () => {
      await rolledBack(client, {}, async () => {
        await stubs();
        // The real guard, attached to a scratch copy of the approval's columns (main's other approval triggers stay out of it).
        await client.query("CREATE TEMP TABLE va_probe ON COMMIT DROP AS SELECT id, tenant_id, revision_id, method FROM app.variation_approval WITH NO DATA");
        await client.query("CREATE TRIGGER guard BEFORE INSERT ON va_probe FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_extra_link_approval_guard()");
        const one = await link(extraOne, { opened: true });
        assert.equal(await approve(one.session, extraOne.revision), "admitted", "its own extra revision");
        assert.match(await approve(one.session, extraTwo.revision), /CUSTOMER_REFUSED/u, "another extra on the same job");
        assert.match(await approve(one.session, extraOneNewer.revision), /CUSTOMER_REFUSED/u, "a newer price of the same extra");
        // A session from a link that isn't an extra link (the quote link) can't agree to an extra in the pilot, so an
        // extra the builder never sent can't be agreed; nor can a customer approval with no provenance row at all.
        const quoteSession = id(next++), quoteGrant = id(next++);
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.customer_portal_session(tenant_id,id,job_id,customer_id,grant_id,token_digest,issued_at,expires_at)
          VALUES ($1,$2,$3,$4,$5,repeat('f',64),now(),now()+interval '1 hour')`, [t1, quoteSession, firmA.job, id(9), quoteGrant]);
        assert.match(await approve(quoteSession, extraTwo.revision), /CUSTOMER_REFUSED/u, "the quote link's session");
        assert.match(await approve(null, extraTwo.revision), /CUSTOMER_REFUSED/u, "no provenance row");
        // The builder's own record of an agreement is untouched.
        assert.equal(await approve(null, extraTwo.revision, "builder_attestation"), "admitted");
      });
    });

    await t.test("rehearsal keeps main's behaviour for customer approvals without an extra link", async () => {
      await rolledBack(client, { rehearsal: true }, async () => {
        await stubs();
        await client.query("CREATE TEMP TABLE va_probe ON COMMIT DROP AS SELECT id, tenant_id, revision_id, method FROM app.variation_approval WITH NO DATA");
        await client.query("CREATE TRIGGER guard BEFORE INSERT ON va_probe FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_extra_link_approval_guard()");
        const quoteSession = id(next++), quoteGrant = id(next++);
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.customer_portal_session(tenant_id,id,job_id,customer_id,grant_id,token_digest,issued_at,expires_at)
          VALUES ($1,$2,$3,$4,$5,repeat('f',64),now(),now()+interval '1 hour')`, [t1, quoteSession, firmA.job, id(9), quoteGrant]);
        assert.equal(await approve(quoteSession, extraTwo.revision), "admitted");
        assert.equal(await approve(null, extraTwo.revision), "admitted");
      });
    });

    await t.test("outside review P1: VAT on an extra follows the accepted quote's VAT mark, never its tax amount, and is stored at send", async () => {
      const vat = async (snapshot, net) => {
        await client.query("SAVEPOINT vat");
        try {
          const row = (await client.query("SELECT * FROM app.v2_pilot_extra_vat($1::jsonb,$2)", [snapshot === null ? null : JSON.stringify(snapshot), net])).rows[0];
          await client.query("RELEASE SAVEPOINT vat");
          return [row.vat_charged, Number(row.vat_pence), Number(row.total_pence)];
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT vat"); return error.message; }
      };
      await rolledBack(client, {}, async () => {
        // A VAT-registered firm's fully discounted quote (tax 0) still charges VAT on a new extra.
        assert.deepEqual(await vat({ taxPence: 0 }, 10000), [true, 2000, 12000]);
        assert.deepEqual(await vat({ taxPence: 4000 }, 8500), [true, 1700, 10200]);
        // Only CW-11c's explicit "no VAT" mark turns it off.
        assert.deepEqual(await vat({ taxPence: 0, noVat: true }, 10000), [false, 0, 10000]);
        // Pennies: net / 5 never lands on a half, so this matches core's half-up rule, credits included.
        assert.deepEqual(await vat({}, 1003), [true, 201, 1204]);
        assert.deepEqual(await vat({}, -1003), [true, -201, -1204]);
        // No accepted quote: nothing to follow, so nothing is sent.
        assert.match(await vat(null, 10000), /EXTRA_CHANGED/u);
        // The stored figures must add up, and an extra without VAT stores none.
        await stubs();
        const grant = id(next++);
        const insert = (vatCharged, vatPence, total) => refused(client, `INSERT INTO app.v2_pilot_extra_link(tenant_id,grant_id,job_id,variation_id,revision_id,revision,content_hash,
          signed_delta_pence,vat_charged,vat_pence,total_pence,command_id,firm_digest) VALUES ($1,$2,$3,$4,$5,1,repeat('d',64),10000,$6,$7,$8,$2,'a')`, [t1, grant, firmA.job, extraOne.variation, extraOne.revision, vatCharged, vatPence, total]);
        assert.match(await insert(true, 2000, 10000), /check/u);
        assert.match(await insert(false, 2000, 12000), /check/u);
        assert.equal(await insert(true, 2000, 12000), "admitted");
        // The issuer takes the total the builder was shown and stores the figures; the customer reads them back.
        const issuer = (await client.query("SELECT pg_get_functiondef('app.v2_pilot_issue_extra_link(uuid,uuid,uuid,text,text,text,uuid,integer,bigint,text,uuid,uuid)'::regprocedure) AS d")).rows[0].d;
        assert.match(issuer, /app\.v2_pilot_extra_vat\(doc\.snapshot,r\.signed_delta_pence\)/u);
        assert.match(issuer, /expected_total IS DISTINCT FROM price\.total_pence/u);
        const read = (await client.query("SELECT prosrc FROM pg_proc WHERE oid='identity.v2_pilot_customer_extra(uuid,uuid,uuid,text)'::regprocedure")).rows[0].prosrc;
        assert.match(read, /'vatCharged',l\.vat_charged/u);
        assert.match(read, /'vatPence',l\.vat_pence,'totalPence',l\.total_pence/u);
        assert.doesNotMatch(read, /taxPence/u);
      });
    });

    await t.test("firm separation: another firm's owner issuing a link on this firm's job is refused like a missing job, and writes nothing", async () => {
      const issue = async (firm, job) => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firm.member]);
        await client.query("SAVEPOINT issue");
        try {
          await client.query("SELECT app.v2_pilot_issue_extra_link($1,$2,$3,$4,$5,$6,$7,1,10200,$8,$9,NULL)",
            [t1, job, id(9), firm.digest, "f".repeat(64), "x", extraOne.variation, "sam@example.com", id(next++)]);
          await client.query("RELEASE SAVEPOINT issue");
          return "issued";
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT issue"); return error.message; }
      };
      const written = async () => (await client.query(`SELECT (SELECT count(*) FROM app.customer_portal_grant)::int AS grants,
        (SELECT count(*) FROM app.action_outbox)::int AS outbox, (SELECT count(*) FROM app.v2_pilot_extra_link)::int AS links`)).rows[0];
      await rolledBack(client, {}, async () => {
        await stubs();
        // Both firms' owners are real, current memberships whose session names their own identity user, so the only
        // thing left to refuse firm B is that the job isn't theirs.
        const user = { [firmA.member]: id(41), [firmB.member]: id(42) };
        await client.query(`CREATE OR REPLACE FUNCTION app.authenticate_practice_session(digest text, requested_tenant uuid DEFAULT '11111111-1111-4111-8111-111111111111'::uuid)
          RETURNS TABLE(tenant_id uuid, membership_id uuid, identity_user_id uuid) LANGUAGE sql STABLE AS $$
          SELECT requested_tenant, m, u FROM (SELECT CASE digest WHEN '${firmA.digest}' THEN '${firmA.member}'::uuid WHEN '${firmB.digest}' THEN '${firmB.member}'::uuid END AS m,
            CASE digest WHEN '${firmA.digest}' THEN '${user[firmA.member]}'::uuid WHEN '${firmB.digest}' THEN '${user[firmB.member]}'::uuid END AS u) x $$`);
        for (const firm of [firmA, firmB]) {
          await client.query("INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES ($1,$2,$3,$4,'owner')", [t1, firm.member, id(43), user[firm.member]]);
          await client.query("UPDATE app.job SET status='live', provenance='system_generated_quote' WHERE tenant_id=$1 AND id=$2", [t1, firm.job]);
        }
        const before = await written();
        // Positive control: firm A's owner on firm A's job gets past every firm check to the extra itself.
        assert.match(await issue(firmA, firmA.job), /EXTRA_CHANGED/u);
        assert.match(await issue(firmB, firmA.job), /CUSTOMER_REFUSED/u, "firm B on firm A's job");
        assert.match(await issue(firmB, id(99)), /CUSTOMER_REFUSED/u, "a job that doesn't exist");
        assert.deepEqual(await written(), before, "no grant, outbox row or link was written");
      });
    });

    await t.test("outside review A9.2: the issuer sends only to the address the builder confirmed, read under the binding lock", async () => {
      const customer = id(9), revisionRow = id(61), binding = id(62), quoteVersion = id(63);
      const issue = async expected => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firmA.member]);
        await client.query("SAVEPOINT issue");
        try {
          await client.query("SELECT app.v2_pilot_issue_extra_link($1,$2,$3,$4,$5,$6,$7,1,10200,$8,$9,NULL)",
            [t1, firmA.job, customer, firmA.digest, "f".repeat(64),
             `customer-extra-signin-reference.v1:${t1}/${firmA.job}/${customer}/${extraOne.revision}/${"n".repeat(43)}`, extraOne.variation, expected, id(next++)]);
          await client.query("RELEASE SAVEPOINT issue");
          return "issued";
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT issue"); return error.message; }
      };
      const written = async () => (await client.query(`SELECT (SELECT count(*) FROM app.customer_portal_grant)::int AS grants,
        (SELECT count(*) FROM app.action_outbox)::int AS outbox, (SELECT count(*) FROM app.v2_pilot_extra_link)::int AS links`)).rows[0];
      await rolledBack(client, {}, async () => {
        await stubs();
        await client.query(`CREATE OR REPLACE FUNCTION app.authenticate_practice_session(digest text, requested_tenant uuid DEFAULT '11111111-1111-4111-8111-111111111111'::uuid)
          RETURNS TABLE(tenant_id uuid, membership_id uuid, identity_user_id uuid) LANGUAGE sql STABLE AS $$
          SELECT requested_tenant, CASE digest WHEN '${firmA.digest}' THEN '${firmA.member}'::uuid END, '${id(41)}'::uuid $$`);
        await client.query("INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES ($1,$2,$3,$4,'owner')", [t1, firmA.member, id(43), id(41)]);
        // Fixture rows carry only the columns the issuer reads: inside this rolled-back transaction the other columns'
        // NOT NULL and CHECK rules are lifted (the issuer's own logic is untouched).
        for (const table of ["quote_document_version", "variation", "variation_revision", "customer_revision", "job_party_binding"]) {
          const { rows } = await client.query(`SELECT 'ALTER TABLE app.'||$1||' DROP CONSTRAINT '||quote_ident(conname) AS q FROM pg_constraint WHERE conrelid=('app.'||$1)::regclass AND contype='c'
            UNION ALL SELECT 'ALTER TABLE app.'||$1||' ALTER COLUMN '||quote_ident(a.attname)||' DROP NOT NULL' FROM pg_attribute a
            WHERE a.attrelid=('app.'||$1)::regclass AND a.attnum>0 AND NOT a.attisdropped AND a.attnotnull
              AND a.attname NOT IN (SELECT unnest(string_to_array(regexp_replace(pg_get_constraintdef(c.oid),'^PRIMARY KEY \\((.*)\\)$','\\1'),', ')) FROM pg_constraint c WHERE c.conrelid=a.attrelid AND c.contype='p')`, [table]);
          for (const { q } of rows) await client.query(q);
        }
        // A priced extra at revision 1 (£85 + VAT = £102) on the builder's own live job, with an accepted VAT quote.
        await client.query("INSERT INTO app.quote_document_version(tenant_id,job_id,id,snapshot) VALUES ($1,$2,$3,'{}'::jsonb)", [t1, firmA.job, quoteVersion]);
        await client.query("UPDATE app.job SET status='live', provenance='system_generated_quote', accepted_quote_version_id=$3 WHERE tenant_id=$1 AND id=$2", [t1, firmA.job, quoteVersion]);
        await client.query("INSERT INTO app.variation(tenant_id,job_id,id,state,current_revision_id) VALUES ($1,$2,$3,'priced',$4)", [t1, firmA.job, extraOne.variation, extraOne.revision]);
        await client.query("INSERT INTO app.variation_revision(tenant_id,job_id,variation_id,id,revision,signed_delta_pence,content_hash) VALUES ($1,$2,$3,$4,1,8500,repeat('d',64))",
          [t1, firmA.job, extraOne.variation, extraOne.revision]);
        // The job's saved customer: the same customer whose email changes between the builder's check and the issuer.
        await client.query("INSERT INTO app.customer_revision(tenant_id,id,payload) VALUES ($1,$2,$3::jsonb)", [t1, revisionRow, JSON.stringify({ email: "New.Address@example.com" })]);
        await client.query("INSERT INTO app.job_party_binding(tenant_id,job_id,id,customer_id,customer_revision_id,revision) VALUES ($1,$2,$3,$4,$5,2)", [t1, firmA.job, binding, customer, revisionRow]);
        await client.query("INSERT INTO app.job_party_current(tenant_id,job_id,binding_id) VALUES ($1,$2,$3)", [t1, firmA.job, binding]);
        // An earlier live link for this revision, so a request that passes every check stops at "already sent", before writing.
        await link(extraOne);
        await client.query("SET LOCAL session_replication_role = origin");
        const before = await written();
        assert.match(await issue("sam@example.com"), /EXTRA_CHANGED/u, "the address the builder confirmed was the old one");
        assert.match(await issue(null), /EXTRA_CHANGED/u, "no confirmed address");
        assert.deepEqual(await written(), before, "a refused address writes no grant, outbox row or link");
        // Positive control: the confirmed address (any case, any surrounding spaces) passes, reaching the one-link check.
        assert.match(await issue(" new.address@EXAMPLE.com "), /EXTRA_LINK_ALREADY_SENT/u);
      });
    });

    // Outside review BA12-2 (as 2391 for the quote): the original Send request, replayed after the builder withdrew the
    // link and past the one-minute pace, sends nothing; the same id for another extra or address is refused; sending the
    // revision again names the ended link. The real issuer runs on a priced extra (the A9.2 fixture above).
    await t.test("outside review BA12-2: an old extra Send replayed after a withdrawal sends nothing; sending again names the ended link", async () => {
      const customer = id(9), revisionRow = id(61), binding = id(62), quoteVersion = id(63);
      const issue = async ({ command, replaces = null, firm = firmA, recipient = "new.address@example.com" }) => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firm.member]);
        await client.query("SAVEPOINT issue");
        try {
          await client.query("SELECT app.v2_pilot_issue_extra_link($1,$2,$3,$4,$5,$6,$7,1,10200,$8,$9,$10)",
            [t1, firmA.job, customer, firm.digest, "f".repeat(64),
             `customer-extra-signin-reference.v1:${t1}/${firmA.job}/${customer}/${extraOne.revision}/${"n".repeat(43)}`, extraOne.variation, recipient, command, replaces]);
          await client.query("RELEASE SAVEPOINT issue");
          return "issued";
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT issue"); return error.message; }
      };
      const written = async () => (await client.query(`SELECT (SELECT count(*) FROM app.customer_portal_grant)::int AS grants,
        (SELECT count(*) FROM app.action_outbox)::int AS outbox, (SELECT count(*) FROM app.v2_pilot_extra_link)::int AS links`)).rows[0];
      await rolledBack(client, {}, async () => {
        await stubs();
        await client.query(`CREATE OR REPLACE FUNCTION app.authenticate_practice_session(digest text, requested_tenant uuid DEFAULT '11111111-1111-4111-8111-111111111111'::uuid)
          RETURNS TABLE(tenant_id uuid, membership_id uuid, identity_user_id uuid) LANGUAGE sql STABLE AS $$
          SELECT requested_tenant, CASE digest WHEN '${firmA.digest}' THEN '${firmA.member}'::uuid END, '${id(41)}'::uuid $$`);
        await client.query("INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES ($1,$2,$3,$4,'owner')", [t1, firmA.member, id(43), id(41)]);
        // Fixture rows carry only the columns the issuer reads: inside this rolled-back transaction the other columns'
        // NOT NULL and CHECK rules are lifted (the issuer's own logic is untouched).
        for (const table of ["quote_document_version", "variation", "variation_revision", "customer_revision", "job_party_binding"]) {
          const { rows } = await client.query(`SELECT 'ALTER TABLE app.'||$1||' DROP CONSTRAINT '||quote_ident(conname) AS q FROM pg_constraint WHERE conrelid=('app.'||$1)::regclass AND contype='c'
            UNION ALL SELECT 'ALTER TABLE app.'||$1||' ALTER COLUMN '||quote_ident(a.attname)||' DROP NOT NULL' FROM pg_attribute a
            WHERE a.attrelid=('app.'||$1)::regclass AND a.attnum>0 AND NOT a.attisdropped AND a.attnotnull
              AND a.attname NOT IN (SELECT unnest(string_to_array(regexp_replace(pg_get_constraintdef(c.oid),'^PRIMARY KEY \\((.*)\\)$','\\1'),', ')) FROM pg_constraint c WHERE c.conrelid=a.attrelid AND c.contype='p')`, [table]);
          for (const { q } of rows) await client.query(q);
        }
        // A priced extra at revision 1 (£85 + VAT = £102) on the builder's own live job, with an accepted VAT quote.
        await client.query("INSERT INTO app.quote_document_version(tenant_id,job_id,id,snapshot) VALUES ($1,$2,$3,'{}'::jsonb)", [t1, firmA.job, quoteVersion]);
        await client.query("UPDATE app.job SET status='live', provenance='system_generated_quote', accepted_quote_version_id=$3 WHERE tenant_id=$1 AND id=$2", [t1, firmA.job, quoteVersion]);
        await client.query("INSERT INTO app.variation(tenant_id,job_id,id,state,current_revision_id) VALUES ($1,$2,$3,'priced',$4)", [t1, firmA.job, extraOne.variation, extraOne.revision]);
        await client.query("INSERT INTO app.variation_revision(tenant_id,job_id,variation_id,id,revision,signed_delta_pence,content_hash) VALUES ($1,$2,$3,$4,1,8500,repeat('d',64))",
          [t1, firmA.job, extraOne.variation, extraOne.revision]);
        // The job's saved customer: the same customer whose email changes between the builder's check and the issuer.
        await client.query("INSERT INTO app.customer_revision(tenant_id,id,payload) VALUES ($1,$2,$3::jsonb)", [t1, revisionRow, JSON.stringify({ email: "New.Address@example.com" })]);
        await client.query("INSERT INTO app.job_party_binding(tenant_id,job_id,id,customer_id,customer_revision_id,revision) VALUES ($1,$2,$3,$4,$5,2)", [t1, firmA.job, binding, customer, revisionRow]);
        await client.query("INSERT INTO app.job_party_current(tenant_id,job_id,binding_id) VALUES ($1,$2,$3)", [t1, firmA.job, binding]);
        // The builder's first confirmed send of this revision (command "first"), long enough ago to be past the minute,
        // then withdrawn.
        const first = id(800), again = id(801), other = id(802);
        const sent = await link(extraOne, { ago: "10 minutes", withdrawn: true, command: first, recipient: "new.address@example.com" });
        await client.query("SET LOCAL session_replication_role = origin");
        const before = await written();
        // The original request replayed: refused, no grant, no email.
        assert.match(await issue({ command: first }), /EXTRA_LINK_ALREADY_SENT/u);
        assert.deepEqual(await written(), before, "a replay writes no grant, outbox row or link");
        // The same id for another address is another request: refused.
        // (Customer revisions are immutable, so the saved address is changed with triggers off, for the fixture only.)
        const address = async email => {
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query("UPDATE app.customer_revision SET payload=$2::jsonb WHERE id=$1", [revisionRow, JSON.stringify({ email })]);
          await client.query("SET LOCAL session_replication_role = origin");
        };
        await address("other@example.com");
        assert.match(await issue({ command: first, recipient: "other@example.com" }), /COMMAND_CONFLICT/u);
        await address("New.Address@example.com");
        // Another builder's request carrying the same id (here a session this fixture doesn't bind) is refused before any
        // command is looked up; the firm-separation test above covers a bound builder of another firm.
        assert.match(await issue({ command: first, firm: firmB }), /REQUEST_BINDING_REFUSED/u);
        // A new tap that names nothing: the revision was sent before and its link ended.
        assert.match(await issue({ command: other }), /EXTRA_LINK_ENDED/u);
        // Naming some other link: refused.
        assert.match(await issue({ command: other, replaces: id(999) }), /EXTRA_CHANGED/u);
        assert.deepEqual(await written(), before, "every refusal above writes nothing");
        // The builder's "Send a new link", naming the ended link: one new link, recorded with its command.
        // (The fixture has no real account, binding or audit rows, so this one write runs with foreign keys off, and main's
        // grant-currency and audit helpers answer as for a real job, in this rolled-back transaction only. The issuer's
        // own checks and writes are unchanged.)
        await client.query("CREATE OR REPLACE FUNCTION app.customer_portal_current(g app.customer_portal_grant) RETURNS boolean LANGUAGE sql AS $$ SELECT g.revoked_at IS NULL $$");
        await client.query("CREATE OR REPLACE FUNCTION app.customer_portal_audit(t uuid,subject uuid,kind text) RETURNS void LANGUAGE sql AS $$ SELECT $$");
        await client.query("SET LOCAL session_replication_role = replica");
        assert.equal(await issue({ command: again, replaces: sent.grant }), "issued");
        await client.query("SET LOCAL session_replication_role = origin");
        const after = await written();
        assert.deepEqual(after, { grants: before.grants + 1, outbox: before.outbox + 1, links: before.links + 1 });
        assert.deepEqual((await client.query("SELECT command_id::text AS c, replaces_grant_id::text AS r, firm_digest AS f FROM app.v2_pilot_extra_link WHERE command_id=$1", [again])).rows,
          [{ c: again, r: sent.grant, f: firmA.digest }]);
        // That replacement replayed: nothing more.
        assert.match(await issue({ command: again, replaces: sent.grant }), /EXTRA_LINK_ALREADY_SENT/u);
        assert.deepEqual(await written(), after);
      });
    });

    await t.test("the builder's read: the newest link per extra on their own job, agreed only through that link; another firm can't read it", async () => {
      const state = async (firm, job) => {
        await client.query("SELECT set_config('probe.actor',$1,true)", [firm.member]);
        await client.query("SAVEPOINT state");
        try {
          const rows = (await client.query("SELECT app.v2_pilot_extra_link_state($1,$2,$3) AS s", [t1, job, firm.digest])).rows[0].s;
          await client.query("RELEASE SAVEPOINT state");
          return rows;
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT state"); return error.message; }
      };
      await rolledBack(client, {}, async () => {
        await stubs();
        assert.deepEqual(await state(firmA, firmA.job), []);
        const old = await link(extraOne, { ago: "2 hours", withdrawn: true });
        const newer = await link(extraOneNewer, { revision: 2, ago: "1 hour", opened: true });
        const two = await link(extraTwo, { ago: "30 minutes" });
        // The customer agreed to the newer price through its own link.
        await client.query(`INSERT INTO app.variation_approval(id,tenant_id,job_id,variation_id,revision_id,revision,content_hash,signed_delta_pence,method,approved_at)
          VALUES ($1,$2,$3,$4,$5,2,repeat('d',64),8500,'customer_authenticated',now())`, [id(900), t1, firmA.job, extraOne.variation, extraOneNewer.revision]);
        await client.query("INSERT INTO app.customer_variation_approval(tenant_id,variation_approval_id,customer_session_id,customer_command_hash) VALUES ($1,$2,$3,repeat('e',64))", [t1, id(900), newer.session]);
        const rows = await state(firmA, firmA.job);
        assert.deepEqual(rows.map(r => [r.linkId, r.extraId, r.revision, r.revoked, r.agreedAt !== null]),
          [[two.grant, extraTwo.variation, 1, false, false], [newer.grant, extraOne.variation, 2, false, true]]);
        assert.ok(!rows.some(r => r.linkId === old.grant), "only the newest link per extra");
        // Another firm's builder: refused on this job; their own job shows none of it.
        assert.match(await state(firmB, firmA.job), /REQUEST_BINDING_REFUSED/u);
        assert.deepEqual(await state(firmB, firmB.job), []);
        // The binding can't be changed or removed afterwards.
        await client.query("SET LOCAL session_replication_role = origin");
        assert.match(await refused(client, "UPDATE app.v2_pilot_extra_link SET revision_id=$1 WHERE grant_id=$2", [extraTwo.revision, newer.grant]), /PILOT_EXTRA_LINK_IMMUTABLE/u);
        assert.match(await refused(client, "DELETE FROM app.v2_pilot_extra_link WHERE grant_id=$1", [newer.grant]), /PILOT_EXTRA_LINK_IMMUTABLE/u);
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
