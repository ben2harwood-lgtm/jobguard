// P4 (migration 2343, decision B): in pilot, linked practice opens only for a credential whose real membership
// app.v2_pilot_linked_practice_allowed admits (P1b fills it in; 2343 creates it closed).
// Uses an isolated real PostgreSQL cluster; it never touches the launcher's rehearsal database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { authenticatePracticeSession, enterLinkedPracticeCompany, IdentityRepository, withTenant } from "../../packages/db/dist/index.js";
import { PersistedAuthProvider } from "../../apps/api/dist/auth/index.js";
import { inviteFirstOwner } from "./pilot-operator.mjs";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { provisionPilot } from "./pilot-bootstrap.mjs";
import { endPools } from "./test/end-pools.mjs";

const PRACTICE_TENANT = "11111111-1111-4111-8111-111111111111";
const IDENTITY_TENANT = "44444444-4444-4444-8444-444444444444";
const MEMBERSHIP = "66666666-6666-4666-8666-666666666666";
const CREDENTIAL = "c".repeat(64);
const NARROWED = "IF app.v2_is_pilot() AND NOT app.v2_pilot_linked_credential_allowed(p_credential) THEN RETURN; END IF;";
const migration = name => readFile(new URL(`../../packages/db/migrations/${name}.sql`, import.meta.url), "utf8");

// Inside a rolled-back transaction: a bare link row (test administrator, FKs off) and, optionally, an open contract.
async function withCredential(client, { allowed, rehearsal = false }, body) {
  await client.query("BEGIN");
  try {
    if (rehearsal) {
      await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
      await client.query("UPDATE app.v2_deployment SET mode='rehearsal'");
    }
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`INSERT INTO control_plane.identity_practice_credential
      (token_digest,parent_session_id,identity_tenant_id,membership_id,owner_digest) VALUES ($1,gen_random_uuid(),$2,$3,$4)`,
    [CREDENTIAL, IDENTITY_TENANT, MEMBERSHIP, "d".repeat(64)]);
    await client.query("SET LOCAL session_replication_role = origin");
    if (allowed) {
      await client.query(`CREATE OR REPLACE FUNCTION app.v2_pilot_linked_practice_allowed(identity_tenant uuid, membership uuid)
        RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
        AS $fn$ SELECT (identity_tenant, membership) = ('${IDENTITY_TENANT}'::uuid, '${MEMBERSHIP}'::uuid) $fn$`);
    }
    return await body();
  } finally { await client.query("ROLLBACK"); }
}

// Past the pilot guard the credential reaches linked_practice_authority, which refuses this bare row.
async function lp6(client) {
  await client.query("SAVEPOINT lp6");
  try {
    const { rowCount } = await client.query("SELECT * FROM app.lp6_session_authority('practice',$1,$2)", [CREDENTIAL, PRACTICE_TENANT]);
    await client.query("RELEASE SAVEPOINT lp6");
    return rowCount === 0 ? "closed" : "rows";
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT lp6");
    if (/REQUEST_BINDING_REFUSED/u.test(error.message)) return "past guard";
    throw error;
  }
}

test("P4 2343 real PostgreSQL: pilot linked practice only for an admitted membership", { timeout: 240_000 }, async t => {
  // P1c: the pilot schema step runs every V2 migration, so the cluster takes the V2 server shape (port 56432, a data
  // directory ending /.jobguard/v2/postgres). Inside the seed suite the launcher holds 56432 and this skips; CI runs it
  // again after stopping the launcher, with V2_PILOT_ISOLATED=1, where a busy port is a failure (as pilot.integration).
  const root = await mkdtemp(join(tmpdir(), "jobguard-p4-"));
  const directory = join(root, ".jobguard", "v2", "postgres");
  await mkdir(join(root, ".jobguard", "v2"), { recursive: true });
  for (const path of [root, join(root, ".jobguard"), join(root, ".jobguard", "v2")]) await chmod(path, 0o755);
  const port = 56432;
  const strict = process.env.V2_PILOT_ISOLATED === "1";
  let free = false;
  for (let waited = 0; !free; waited += 2) {
    free = await freePort(port, 1).catch(() => null) === port;
    if (free || !strict || waited >= 60) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (!free) {
    await rm(root, { recursive: true, force: true });
    if (strict) throw new Error("port 56432 is still in use; the isolated P4 test cannot run");
    t.skip("port 56432 is in use (a V2 launcher is running)"); return;
  }
  const secret = name => `p4-${name}-isolated-test-only-0123456789`;
  const targets = { runtimePassword: secret("runtime"),
    logins: { identity: secret("identity"), actions: secret("actions"), queue: secret("queue"), shadow: secret("shadow") },
    graphileUrl: `postgresql://jobguard_v2_queue:${secret("queue")}@127.0.0.1:${port}/jobguard_v2_local` };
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
    process.env.JOBGUARD_ENV = "pilot_no_charge";
    await provisionPilot(client, targets);
    const lp6Catalog = async () => (await client.query(`SELECT prosrc, proacl::text, pg_get_userbyid(proowner) AS owner
      FROM pg_proc WHERE oid='app.lp6_session_authority(text,text,uuid)'::regprocedure`)).rows[0];

    await t.test("2276's closed guard is replaced by the narrowed one, once", async () => {
      const { prosrc, owner } = await lp6Catalog();
      assert.equal(prosrc.split(NARROWED).length, 2);
      assert.equal(prosrc.includes("IF app.v2_is_pilot() THEN RETURN; END IF;"), false);
      assert.equal(owner, "jobguard_session_lookup");
    });

    await t.test("the contract starts closed: a linked credential gets nothing in pilot", async () => {
      assert.equal((await client.query("SELECT app.v2_pilot_linked_practice_allowed($1,$2) AS ok", [IDENTITY_TENANT, MEMBERSHIP])).rows[0].ok, false);
      assert.equal(await withCredential(client, { allowed: false }, () => lp6(client)), "closed");
      assert.equal((await client.query("SELECT app.v2_pilot_linked_credential_allowed($1) AS ok", [CREDENTIAL])).rows[0].ok, false);
    });

    await t.test("an admitted membership passes the pilot guard; another credential does not", async () => {
      assert.equal(await withCredential(client, { allowed: true }, () => lp6(client)), "past guard");
      assert.equal(await withCredential(client, { allowed: true }, async () =>
        (await client.query("SELECT app.v2_pilot_linked_credential_allowed($1) AS ok", ["e".repeat(64)])).rows[0].ok), false);
    });

    await t.test("rehearsal never reaches the guard", async () => {
      assert.equal(await withCredential(client, { allowed: false, rehearsal: true }, () => lp6(client)), "past guard");
    });

    // CW-46 2347: the runtime may also ask the credential check (the web's practice gate refuses an un-admitted
    // pilot credential up front); the contract itself stays unreachable to both.
    await t.test("grants: session lookup and runtime read the credential check; neither reaches the contract", async () => {
      const rows = (await client.query(`SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
          has_function_privilege('jobguard_runtime', p.oid, 'EXECUTE') AS runtime,
          has_function_privilege('jobguard_session_lookup', p.oid, 'EXECUTE') AS lookup
        FROM pg_proc p WHERE p.pronamespace='app'::regnamespace
          AND p.proname IN ('v2_pilot_linked_practice_allowed','v2_pilot_linked_credential_allowed') ORDER BY p.proname`)).rows;
      assert.deepEqual(rows, [
        { proname: "v2_pilot_linked_credential_allowed", owner: "jobguard_migration", prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], runtime: true, lookup: true },
        { proname: "v2_pilot_linked_practice_allowed", owner: "jobguard_migration", prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"], runtime: false, lookup: false },
      ]);
    });

    await t.test("2343 runs twice, and never closes a contract P1b already opened", async () => {
      const before = await lp6Catalog();
      await client.query("BEGIN");
      try {
        await client.query(`CREATE OR REPLACE FUNCTION app.v2_pilot_linked_practice_allowed(identity_tenant uuid, membership uuid)
          RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$ SELECT true $fn$`);
        await client.query(await migration("2343_v2_pilot_linked_practice_redeemed"));
        assert.deepEqual(await lp6Catalog(), before);
        // A later bootstrap pass re-runs 2276 before 2343: 2276 re-adds its closed guard, 2343 takes it out again.
        await client.query(await migration("2276_v2_pilot_linked_practice_off"));
        await client.query(await migration("2343_v2_pilot_linked_practice_redeemed"));
        assert.deepEqual(await lp6Catalog(), before, "2276 then 2343 again leaves the narrowed guard exactly once");
        assert.equal((await client.query("SELECT app.v2_pilot_linked_practice_allowed($1,$2) AS ok", [IDENTITY_TENANT, MEMBERSHIP])).rows[0].ok, true);
      } finally { await client.query("ROLLBACK"); }
    });

    await t.test("2395: only the signed-in pilot firm sees its quote opening", async () => {
      const identity = new Pool({ ...connection, database: "jobguard_v2_local", user: "jobguard_identity", password: targets.logins.identity });
      const runtime = new Pool({ ...connection, database: "jobguard_v2_local", user: "jobguard_runtime", password: targets.runtimePassword });
      const local = process.env.JOBGUARD_LOCAL_V2;
      process.env.JOBGUARD_LOCAL_V2 = "1";
      try {
        const secret = randomUUID();
        const codes = new Map();
        const provider = new PersistedAuthProvider(new IdentityRepository(identity), secret, {
          assertRecipient(_address, mode) { assert.equal(mode, "pilot_no_charge"); },
          async deliver(message) { codes.set(message.email, message.code); return { environment: message.environment, externalActions: 1 }; },
        }, "pilot_no_charge", () => Date.now());
        const owner = async n => {
          const email = `owner@quote${n}.example`;
          const { invitationId } = await inviteFirstOwner(client, `Quote Builders ${n}`, email);
          await provider.requestCode({ email, purpose: "invitation", invitationId, ip: `198.51.100.${n}` });
          const session = await provider.verifyCode(email, "invitation", codes.get(email), invitationId);
          const token = await enterLinkedPracticeCompany(identity, session.sessionToken, secret,
            { version: "linked-practice-company.v1", action: "enter" });
          return authenticatePracticeSession(runtime, token);
        };
        const a = await owner(1), b = await owner(2);
        assert.notEqual(a.digest, b.digest);
        assert.equal(a.context.tenantId, b.context.tenantId);
        const job = randomUUID(), doc = randomUUID(), grant = randomUUID(), customer = randomUUID();
        // Bare quote fixtures only. Both pilot credentials, request bindings and the runtime read are real.
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(`INSERT INTO app.job(id,tenant_id,title,practice_session_digest,practice_scenario)
          VALUES ($1,$2,'Pilot quote',$3,'capture')`, [job, a.context.tenantId, a.digest]);
        await client.query(`INSERT INTO app.customer_portal_grant(tenant_id,id,company_id,job_id,customer_id,party_binding_id,
          customer_revision_id,token_digest,issuer_membership_id,outbox_id,issued_at,expires_at,quote_document_id,quote_document_version,quote_document_hash)
          VALUES ($1,$2,$3,$4,$3,$3,$3,repeat('a',64),$5,$3,now(),now()+interval '30 days',$6,1,repeat('c',64))`,
        [a.context.tenantId, grant, customer, job, a.membershipId, doc]);
        const { rows: [session] } = await client.query(`INSERT INTO app.customer_portal_session(tenant_id,id,job_id,customer_id,
          grant_id,token_digest,issued_at,expires_at) VALUES ($1,$2,$3,$4,$5,repeat('b',64),now(),now()+interval '1 hour') RETURNING issued_at`,
        [a.context.tenantId, randomUUID(), job, customer, grant]);
        await client.query("COMMIT");
        const opened = firm => withTenant(runtime, firm.context, async db =>
          (await db.$client.query("SELECT app.v2_quote_opened_at($1,$2) AS opened", [job, doc])).rows[0].opened);
        assert.deepEqual(await opened(a), session.issued_at);
        assert.equal(await opened(b), null);
      } finally {
        if (local === undefined) delete process.env.JOBGUARD_LOCAL_V2; else process.env.JOBGUARD_LOCAL_V2 = local;
        await endPools(identity, runtime);
      }
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    // Every connection has closed before the server stops (see endPools).
    await endPools(admin, control);
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
  }
});
