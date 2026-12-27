// 2362: the identity role reads the V2 pilot marker through identity.v2_is_pilot(). Before it, jobguard_identity's call
// to app.v2_is_pilot() failed with 42501 (no USAGE on schema app), so POST /api/auth/practice refused every pilot owner.
// Isolated real PostgreSQL cluster with the P1b harness: a real pilot first owner, signed in through the API's provider,
// enters their firm through the same TypeScript the web route calls, on a pool connected as jobguard_identity.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { enterLinkedPracticeCompany, IdentityRepository, requireV2Features, requireV2IdentityFeatures } from "../../packages/db/dist/index.js";
import { PersistedAuthProvider } from "../../apps/api/dist/auth/index.js";
import { inviteFirstOwner } from "./pilot-operator.mjs";

const SECRET = "identity-marker-isolated-code-key-0123456789";
const enter = { version: "linked-practice-company.v1", action: "enter" };
const pilotEnv = { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" };

// The API's pilot provider, with codes captured instead of sent (as in p1b-pilot-first-owner.integration.test.mjs).
function pilotProvider(identityPool) {
  const codes = new Map();
  let clock = Date.now(), requests = 0;
  const email = {
    assertRecipient(_address, environment) { if (environment !== "pilot_no_charge") throw new Error("not pilot"); },
    async deliver(message) { codes.set(message.email, message.code); return { environment: message.environment, externalActions: 1 }; },
  };
  const provider = new PersistedAuthProvider(new IdentityRepository(identityPool), SECRET, email, "pilot_no_charge", () => clock);
  const signIn = async (address, purpose, invitationId) => {
    clock += 61_000;
    requests += 1;
    await provider.requestCode({ email: address, purpose, ...(invitationId ? { invitationId } : {}), ip: `198.51.100.${requests % 200}` });
    return provider.verifyCode(address, purpose, codes.get(address), invitationId);
  };
  return { provider, signIn };
}

// enterLinkedPracticeCompany reads process.env, as the web route does.
async function withEnv(env, run) {
  const saved = { JOBGUARD_LOCAL_V2: process.env.JOBGUARD_LOCAL_V2, JOBGUARD_ENV: process.env.JOBGUARD_ENV };
  Object.assign(process.env, env);
  try { return await run(); } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test("2362 real PostgreSQL: a pilot owner enters their firm on the identity role; schema app stays closed to it", { timeout: 300_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-identity-marker-"));
  const port = await freePort(60900, 100);
  const password = "identity-marker-isolated-test-only";
  const postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "postgres", password,
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  let control, admin, client, operator;
  const pools = [];
  const identityPool = () => { const pool = new Pool({ ...connection, max: 2, options: "-c role=jobguard_identity" }); pools.push(pool); return pool; };
  let connection;
  try {
    await postgres.initialise();
    await postgres.start();
    connection = { host: "127.0.0.1", port, user: "postgres", password, database: "jobguard_v2_local" };
    control = new Pool({ ...connection, database: "postgres", max: 1 });
    await control.query("CREATE DATABASE jobguard_v2_local");
    admin = new Pool({ ...connection, max: 4 });
    client = await admin.connect();
    operator = await admin.connect();
    const { provisionSyntheticSchema } = await import("../../packages/db/dist/demo-bootstrap.js");
    await provisionSyntheticSchema(client, "jobguard_v2_local", password);
    // As in P1b: this cluster has only the shared migrations, so retarget linked practice's database fence as 2001 does.
    const parent = (await client.query("SELECT pg_get_functiondef('app.linked_practice_parent(text)'::regprocedure) AS d")).rows[0].d;
    await client.query(parent.replace("'jobguard_synthetic_demo'", "'jobguard_v2_local'"));
    await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");
    const identity = identityPool();
    const pilot = pilotProvider(identity);

    await t.test("the identity role: app.v2_is_pilot() is still refused (no USAGE on schema app); identity.v2_is_pilot() answers", async () => {
      await assert.rejects(identity.query("SELECT app.v2_is_pilot()"), error => error.code === "42501" && /schema app/u.test(error.message));
      assert.equal((await identity.query("SELECT identity.v2_is_pilot() AS pilot")).rows[0].pilot, true);
      const meta = (await admin.query(`SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig AS config,
        has_schema_privilege('jobguard_identity', 'app', 'USAGE') AS app_usage,
        ARRAY(SELECT r FROM unnest(ARRAY['jobguard_identity','jobguard_runtime','jobguard_worker','jobguard_session_lookup','public']) r
          WHERE r <> 'public' AND has_function_privilege(r, p.oid, 'EXECUTE')) AS callers,
        EXISTS (SELECT FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_execute
        FROM pg_proc p WHERE p.oid = 'identity.v2_is_pilot()'::regprocedure`)).rows[0];
      assert.deepEqual(meta, { owner: "jobguard_migration", definer: true, config: ["search_path=pg_catalog, pg_temp"],
        app_usage: false, callers: ["jobguard_identity"], public_execute: false });
    });

    await t.test("the old read on the identity pool fails as it did in the pilot; the identity gate opens", async () => {
      await assert.rejects(requireV2Features(identityPool(), "open", pilotEnv), error => error.code === "42501");
      assert.equal(await requireV2IdentityFeatures(identityPool(), "open", pilotEnv), "pilot");
    });

    await t.test("a real pilot first owner enters their firm through enterLinkedPracticeCompany on the identity role", async () => {
      const { firmKey, invitationId } = await inviteFirstOwner(operator, "Marker Builders", "owner@marker.example");
      const session = await pilot.signIn("owner@marker.example", "invitation", invitationId);
      const token = await withEnv(pilotEnv, () => enterLinkedPracticeCompany(identity, session.sessionToken, SECRET, enter));
      assert.match(token, /^[0-9a-f-]{36}$/u);
      const { createHash } = await import("node:crypto");
      const row = (await admin.query("SELECT identity_tenant_id FROM control_plane.identity_practice_credential WHERE token_digest=$1",
        [createHash("sha256").update(token).digest("hex")])).rows[0];
      assert.equal(row?.identity_tenant_id, firmKey, "the credential is this firm's");
    });

    await t.test("rehearsal database: the wrapper answers false and the pilot gate stays shut; rehearsal env reads nothing", async () => {
      await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
      await client.query("UPDATE app.v2_deployment SET mode='rehearsal'");
      try {
        const fresh = identityPool();
        assert.equal((await fresh.query("SELECT identity.v2_is_pilot() AS pilot")).rows[0].pilot, false);
        await assert.rejects(requireV2IdentityFeatures(fresh, "open", pilotEnv), { code: "SYNTHETIC_MODE_REQUIRED" });
        const untouched = { query: async () => { throw new Error("rehearsal must not read the marker"); } };
        assert.equal(await requireV2IdentityFeatures(untouched, "open", { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" }), "rehearsal");
      } finally {
        await client.query("UPDATE app.v2_deployment SET mode='pilot'");
        await client.query("ALTER TABLE app.v2_deployment ENABLE TRIGGER v2_deployment_immutable");
      }
    });

    await t.test("2362 runs again without change", async () => {
      const definition = async () => (await admin.query("SELECT pg_get_functiondef('identity.v2_is_pilot()'::regprocedure) AS d")).rows[0].d;
      const before = await definition();
      const { readFile } = await import("node:fs/promises");
      await client.query(await readFile(new URL("../../packages/db/migrations/2362_v2_pilot_identity_marker.sql", import.meta.url), "utf8"));
      assert.equal(await definition(), before);
    });
  } finally {
    operator?.release();
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    // As in P1b: pg-pool's end() resolves before its sockets close, so the server stop can terminate one. Teardown only.
    for (const pool of [...pools, admin, control]) pool?.on("error", () => undefined);
    await Promise.all([...pools, admin, control].map(pool => pool?.end()));
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
