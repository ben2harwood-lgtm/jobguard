// Registered by the full seed suite. Uses an isolated real PostgreSQL cluster;
// it never marks, renames or clears the launcher's rehearsal database.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { lateV2Migrations } from "./migration-order.mjs";
import { deploymentMode, practiceShell, provisionPilot, refusePilotSeed } from "./pilot-bootstrap.mjs";
import { rehearsalLogins } from "./schema.mjs";
import { seedV2 } from "./seed.mjs";
import { mainDefinition } from "./test/main-routines.mjs";
import { endPools } from "./test/end-pools.mjs";

const migration = name => readFile(new URL(`../../packages/db/migrations/${name}.sql`, import.meta.url), "utf8");
const guard = "\n  IF app.v2_is_pilot() THEN RETURN; END IF;";

// P1c: the pilot schema step runs every V2 migration, and 2001 and the firm locks only run on a V2 server (port 56432
// with a data directory ending /.jobguard/v2/postgres, or the compose server). This isolated cluster takes that shape
// in a temporary directory, so it needs port 56432 free (it is not the launcher's cluster: no launcher may be running).
const v2Port = 56432;
const pilotTargets = (password = name => `p1c-${name}-isolated-test-only-0123456789`) => ({
  runtimePassword: password("runtime"),
  logins: { identity: password("identity"), actions: password("actions"), queue: password("queue"), shadow: password("shadow") },
  graphileUrl: `postgresql://jobguard_v2_queue:${password("queue")}@127.0.0.1:${v2Port}/jobguard_v2_local`,
});

test("P1a/P1c real PostgreSQL: complete empty pilot schema, immutable marker, upgrade and rehearsal isolation", { timeout: 600_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "jobguard-p1c-"));
  const directory = join(root, ".jobguard", "v2", "postgres");
  // The cluster may run as a separate postgres user (root CI): it must reach its directory through the parents.
  await mkdir(join(root, ".jobguard", "v2"), { recursive: true });
  for (const path of [root, join(root, ".jobguard"), join(root, ".jobguard", "v2")]) await chmod(path, 0o755);
  const port = v2Port;
  // Inside the seed suite the launcher holds 56432, so this skips there; CI runs it again after stopping the launcher,
  // with V2_PILOT_ISOLATED=1, where a busy port (after up to 60 s for the launcher's cluster to exit) is a failure.
  const strict = process.env.V2_PILOT_ISOLATED === "1";
  let free = false;
  for (let waited = 0; !free; waited += 2) {
    free = await freePort(port, 1).catch(() => null) === port;
    if (free || !strict || waited >= 60) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (!free) {
    if (strict) throw new Error("port 56432 is still in use; the isolated pilot test cannot run");
    t.skip("port 56432 is in use (a V2 launcher is running)"); return;
  }
  const password = "p1a-isolated-test-only";
  const targets = pilotTargets();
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

    await t.test("fresh pilot bootstrap leaves only the empty practice shell: no firms, jobs or money, and refuses replay", async () => {
      await provisionPilot(client, targets);
      assert.equal(await deploymentMode(client), "pilot");
      // Decision B: the linked-practice shell (2001's practice tenant, runtime user, account and owner membership) only.
      for (const [relation, id] of Object.entries(practiceShell)) {
        assert.deepEqual((await client.query(`SELECT id::text FROM ${relation}`)).rows, [{ id }], relation);
      }
      for (const relation of ["app.job", "app.firm_profile", "control_plane.identity_practice_company",
        "control_plane.identity_practice_credential", "control_plane.practice_session", "app.journal", "app.audit_event"]) {
        assert.equal((await client.query(`SELECT count(*)::int AS n FROM ${relation}`)).rows[0].n, 0, relation);
      }
      await assert.rejects(provisionPilot(client, targets), /already marked/u);
      assert.equal((await client.query("SELECT count(*)::int AS n FROM app.v2_deployment")).rows[0].n, 1);
      await assert.rejects(seedV2(client, "unused"), /forbidden in pilot/u);
      await assert.rejects(refusePilotSeed(client, { JOBGUARD_ENV: "synthetic_demo" }), /forbidden in pilot/u);
    });

    await t.test("P1c: the pilot schema is the whole V2 schema, with the deployment's own logins", async () => {
      // 2001 (routine fences retargeted, with its empty practice shell), the closed list's firm locks and the late list all ran.
      const fence = (await client.query("SELECT pg_get_functiondef('app.current_firm_profile_key()'::regprocedure) AS d")).rows[0].d;
      assert.match(fence, /'jobguard_v2_local'/u);
      assert.doesNotMatch(fence, /'jobguard_synthetic_demo'/u);
      for (const [table, policy] of [["app.job", "v2_practice_firm"], ["app.finding_suppression", "v2_practice_firm"]]) {
        assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_policy WHERE polrelid=$1::regclass AND polname=$2", [table, policy])).rows[0].n, 1, `${table} ${policy}`);
      }
      for (const late of lateV2Migrations().filter(m => /^CREATE TABLE IF NOT EXISTS app\.v2_\w+/mu.test(m.sql)).slice(0, 5)) {
        const name = late.sql.match(/^CREATE TABLE IF NOT EXISTS (app\.v2_\w+)/mu)[1];
        assert.ok((await client.query("SELECT to_regclass($1) AS r", [name])).rows[0].r, `${late.name} made ${name}`);
      }
      assert.ok((await client.query("SELECT to_regclass('graphile_worker.migrations') AS r")).rows[0].r, "graphile's own tables");
      // Every V2 login connects with the pilot's own password, and not with the rehearsal's fixed one.
      const logins = { jobguard_runtime: targets.runtimePassword, jobguard_identity: targets.logins.identity,
        jobguard_v2_actions: targets.logins.actions, jobguard_v2_queue: targets.logins.queue, jobguard_v2_shadow: targets.logins.shadow };
      for (const [user, secret] of Object.entries(logins)) {
        const own = new Pool({ host: "127.0.0.1", port, user, password: secret, database: "jobguard_v2_local", max: 1 });
        try { assert.equal((await own.query("SELECT current_user AS u")).rows[0].u, user); } finally { await own.end(); }
      }
      for (const [user, secret] of Object.entries({ ...Object.fromEntries(Object.entries(rehearsalLogins).map(([k, v]) => [
        { identity: "jobguard_identity", actions: "jobguard_v2_actions", queue: "jobguard_v2_queue", shadow: "jobguard_v2_shadow" }[k], v])),
        jobguard_runtime: "v2-local-runtime-only" })) {
        const local = new Pool({ host: "127.0.0.1", port, user, password: secret, database: "jobguard_v2_local", max: 1 });
        try { await assert.rejects(local.query("SELECT 1"), /password authentication failed/u, user); } finally { await local.end(); }
      }
      assert.equal((await client.query("SELECT has_database_privilege('jobguard_v2_queue','jobguard_v2_local','CREATE') AS c")).rows[0].c, false);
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

    await t.test("CW-11c: the marked pilot refuses preview and first send without a VAT answer", async () => {
      const { randomUUID } = await import("node:crypto");
      const { inviteFirstOwner } = await import("./pilot-operator.mjs");
      const { roomsQuote, sqeLayout } = await import("./test/rooms-quote.mjs");
      const { PersistedAuthProvider } = await import("../../apps/api/dist/auth/index.js");
      const { DEMO_TENANT_ID, IdentityRepository, enterLinkedPracticeCompany, QuoteDeliveryRepository } = await import("../../packages/db/dist/index.js");
      const conn = { host: "127.0.0.1", port, database: "jobguard_v2_local", max: 3 };
      const identity = new Pool({ ...conn, user: "jobguard_identity", password: targets.logins.identity });
      const runtime = new Pool({ ...conn, user: "jobguard_runtime", password: targets.runtimePassword });
      const local = process.env.JOBGUARD_LOCAL_V2;
      try {
        process.env.JOBGUARD_LOCAL_V2 = "1";
        assert.equal(await deploymentMode(client), "pilot");
        const email = "builder@cw11c.example", secret = "cw11c-isolated-test-only-code-key-0123456789";
        const { invitationId } = await inviteFirstOwner(client, "Fictional VAT Builders", email);
        let code;
        const auth = new PersistedAuthProvider(new IdentityRepository(identity), secret, {
          assertRecipient(address, env) { assert.equal(address, email); assert.equal(env, "pilot_no_charge"); },
          async deliver(message) { code = message.code; return { environment: message.environment, externalActions: 1 }; },
        }, "pilot_no_charge", () => Date.now());
        await auth.requestCode({ email, purpose: "invitation", invitationId, ip: "198.51.100.4" });
        const session = await auth.verifyCode(email, "invitation", code, invitationId);
        const sessionId = await enterLinkedPracticeCompany(identity, session.sessionToken, secret,
          { version: "linked-practice-company.v1", action: "enter" });
        const recipient = "customer@jobguard-v2.invalid";
        const { app, context, jobId, ids, save } = await roomsQuote(runtime, sessionId, recipient, undefined, DEMO_TENANT_ID);
        await save(0, sqeLayout("itemised")(ids));
        const repo = new QuoteDeliveryRepository(runtime);
        const preview = () => repo.preview(context, jobId, recipient);
        const documents = async () => (await client.query("SELECT count(*)::int AS n FROM app.quote_document_version WHERE job_id=$1", [jobId])).rows[0].n;
        const before = await documents();
        await assert.rejects(preview(), { code: "QUOTE_VAT_REGISTRATION_NEEDED" });
        assert.equal(await documents(), before, "nothing previewed");
        // Make a genuine preview, then reproduce a missing answer on this disposable, single-firm database.
        await app.vatRegistration.record({ version: "v2-vat-registration.v1", commandId: randomUUID(),
          expectedRevision: 0, registered: true, vatNumber: "GB123456782" });
        const paper = await preview();
        assert.ok(paper.documentId);
        assert.equal((await client.query("DELETE FROM app.v2_firm_vat_registration")).rowCount, 1);
        await assert.rejects(repo.issue(context, jobId, { documentId: paper.documentId,
          contentHash: paper.hash, recipient, commandId: randomUUID() }), { code: "QUOTE_VAT_REGISTRATION_NEEDED" });
        assert.equal((await client.query("SELECT count(*)::int AS n FROM app.quote_send WHERE job_id=$1", [jobId])).rows[0].n, 0, "nothing sent");
      } finally {
        if (local === undefined) delete process.env.JOBGUARD_LOCAL_V2; else process.env.JOBGUARD_LOCAL_V2 = local;
        await endPools(runtime, identity);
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
      await client.query("INSERT INTO control_plane.tenant(id) VALUES ('22222222-2222-4222-8222-222222222222')");
      await assert.rejects(provisionPilot(client, targets), /existing seed or identity data/u);
      await client.query("ROLLBACK");
      await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('rehearsal')");
      assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, false);
      await assert.rejects(provisionPilot(client, targets), /already marked/u);
      await refusePilotSeed(client, { JOBGUARD_ENV: "synthetic_demo" });
    });
  } finally {
    if (savedMode === undefined) delete process.env.JOBGUARD_ENV; else process.env.JOBGUARD_ENV = savedMode;
    if (client) { await client.query("ROLLBACK"); client.release(); }
    // Every connection has closed before the server stops (see endPools).
    await endPools(admin, control);
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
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
