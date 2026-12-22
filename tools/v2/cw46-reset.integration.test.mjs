// CW-46 reset (migration 2351): in the V2 pilot a firm keeps ONE owner digest across every sign-in and device, and
// linked practice's "reset" (which would replace it and orphan every job) is refused. Isolated real PostgreSQL
// cluster with the same harness as P1b: a real pilot first owner, signed in through the API's own provider.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { IdentityRepository } from "../../packages/db/dist/index.js";
import { PersistedAuthProvider } from "../../apps/api/dist/auth/index.js";
import { inviteFirstOwner } from "./pilot-operator.mjs";

const enter = { version: "linked-practice-company.v1", action: "enter" };
const reset = { version: "linked-practice-company.v1", action: "reset" };
const migration = name => readFile(new URL(`../../packages/db/migrations/${name}.sql`, import.meta.url), "utf8");

// The API's pilot provider, with codes captured instead of sent (as in p1b-pilot-first-owner.integration.test.mjs).
function pilotProvider(identityPool) {
  const codes = new Map();
  let clock = Date.now();
  const email = {
    assertRecipient(_address, environment) { if (environment !== "pilot_no_charge") throw new Error("not pilot"); },
    async deliver(message) { codes.set(message.email, message.code); return { environment: message.environment, externalActions: 1 }; },
  };
  const provider = new PersistedAuthProvider(new IdentityRepository(identityPool), "cw46-reset-isolated-code-key-0123456789",
    email, "pilot_no_charge", () => clock);
  let requests = 0;
  const signIn = async (address, purpose, invitationId) => {
    clock += 61_000;
    requests += 1;
    await provider.requestCode({ email: address, purpose, ...(invitationId ? { invitationId } : {}), ip: `198.51.100.${requests % 200}` });
    return provider.verifyCode(address, purpose, codes.get(address), invitationId);
  };
  return { provider, signIn };
}

test("CW-46 reset 2351 real PostgreSQL: one owner digest per pilot firm across sign-ins; reset refused in pilot only", { timeout: 300_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-cw46-reset-"));
  const port = await freePort(60800, 100);
  const password = "cw46-reset-isolated-test-only";
  const postgres = new EmbeddedPostgres({ databaseDir: directory, port, user: "postgres", password,
    persistent: false, createPostgresUser: process.getuid?.() === 0,
    initdbFlags: ["--lc-messages=C", "--encoding=UTF8"], onLog: () => undefined });
  let control, admin, identityPool, client, operator;
  try {
    await postgres.initialise();
    await postgres.start();
    const connection = { host: "127.0.0.1", port, user: "postgres", password, database: "jobguard_v2_local" };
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
    identityPool = new Pool({ ...connection, max: 4, options: "-c role=jobguard_identity" });
    const pilot = pilotProvider(identityPool);
    const parentDigest = session => pilot.provider.digest(`session:${session.sessionToken}`);
    const entry = async (session, command, current = null) => {
      const credential = randomBytes(32).toString("hex");
      await identityPool.query("SELECT identity.enter_linked_practice($1,$2,$3,$4)", [parentDigest(session), credential, command, current]);
      return credential;
    };
    const ownerOf = async credential => (await admin.query(
      "SELECT owner_digest FROM control_plane.identity_practice_credential WHERE token_digest=$1", [credential])).rows[0]?.owner_digest;
    const company = async firmKey => (await admin.query(
      "SELECT owner_digest FROM control_plane.identity_practice_company WHERE identity_tenant_id=$1", [firmKey])).rows[0]?.owner_digest;
    const definition = async () => (await client.query(
      "SELECT pg_get_functiondef('identity.enter_linked_practice(text,text,jsonb,text)'::regprocedure) AS d")).rows[0].d;

    await t.test("2351 adds its guard once, at the top, and keeps the routine's owner and grants", async () => {
      const body = await definition();
      assert.equal(body.split("PRACTICE_RESET_UNAVAILABLE").length - 1, 1);
      assert.ok(body.indexOf("PRACTICE_RESET_UNAVAILABLE") < body.indexOf("linked_practice_parent"), "refused before anything is read");
      const meta = (await client.query(`SELECT pg_get_userbyid(proowner) AS owner, has_function_privilege('jobguard_identity', oid, 'EXECUTE') AS identity,
        has_function_privilege('jobguard_runtime', oid, 'EXECUTE') AS runtime FROM pg_proc WHERE oid='identity.enter_linked_practice(text,text,jsonb,text)'::regprocedure`)).rows[0];
      assert.deepEqual(meta, { owner: "jobguard_migration", identity: true, runtime: false });
      await client.query(await migration("2351_v2_pilot_linked_practice_no_reset"));
      assert.equal(await definition(), body, "running 2351 again changes nothing");
    });

    const { firmKey, invitationId } = await inviteFirstOwner(operator, "Reset Builders", "owner@reset.example");
    const first = await pilot.signIn("owner@reset.example", "invitation", invitationId);

    await t.test("two sign-ins (two devices) get two credentials and ONE owner digest, so the firm's jobs stay theirs", async () => {
      const morning = await entry(first, enter);
      const second = await pilot.signIn("owner@reset.example", "signin");
      assert.notEqual(second.sessionToken, first.sessionToken);
      const evening = await entry(second, enter);
      assert.notEqual(evening, morning);
      assert.match(await ownerOf(morning) ?? "", /^[0-9a-f]{64}$/u);
      assert.equal(await ownerOf(evening), await ownerOf(morning));
      assert.equal(await company(firmKey), await ownerOf(morning));
    });

    await t.test("in the pilot, reset is refused before anything changes: same owner digest, nothing revoked", async () => {
      const session = await pilot.signIn("owner@reset.example", "signin");
      const current = await entry(session, enter);
      const owner = await company(firmKey);
      const counts = async () => (await admin.query(`SELECT (SELECT count(*) FROM control_plane.identity_practice_namespace)::int AS namespaces,
        (SELECT count(*) FROM control_plane.practice_session WHERE revoked_at IS NOT NULL)::int AS revoked`)).rows[0];
      const before = await counts();
      await assert.rejects(entry(session, reset, current), error => error.message === "PRACTICE_RESET_UNAVAILABLE" && error.code === "42501");
      assert.equal(await company(firmKey), owner);
      assert.deepEqual(await counts(), before);
      assert.equal((await admin.query("SELECT revoked_at FROM control_plane.practice_session WHERE token_digest=$1", [owner])).rows[0].revoked_at, null);
    });

    // A full rehearsal reset needs a rehearsal identity session (this firm's sessions are pilot ones, which linked practice
    // admits only on a pilot database), and is covered on the shared schema by packages/db/test/real-wayin-linked-practice*.
    // Here: without the pilot marker the guard is skipped, so the same call reaches 0741's own checks instead.
    await t.test("rehearsal (no pilot marker): the guard is skipped and reset reaches 0741's own checks", async () => {
      const session = await pilot.signIn("owner@reset.example", "signin");
      const current = await entry(session, enter);
      await client.query("BEGIN");
      try {
        await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
        await client.query("UPDATE app.v2_deployment SET mode='rehearsal'");
        await assert.rejects(client.query("SELECT identity.enter_linked_practice($1,$2,$3,$4)",
          [parentDigest(session), randomBytes(32).toString("hex"), reset, current]), error => error.message === "UNAUTHENTICATED");
      } finally { await client.query("ROLLBACK"); }
    });

    // Outside review (batch 15): a rehearsal reset with valid rehearsal credentials still succeeds end to end on the
    // GUARDED routine. Same database, rehearsal marker, and this owner's sign-in as a rehearsal (synthetic_demo) one;
    // all inside one rolled-back transaction, so the pilot steps above are untouched.
    await t.test("rehearsal (no pilot marker) with a rehearsal sign-in: reset succeeds on the guarded routine", async () => {
      const session = await pilot.signIn("owner@reset.example", "signin");
      const current = await entry(session, enter);
      const before = await company(firmKey);
      await client.query("BEGIN");
      try {
        await client.query("ALTER TABLE app.v2_deployment DISABLE TRIGGER v2_deployment_immutable");
        await client.query("UPDATE app.v2_deployment SET mode='rehearsal'");
        await client.query("UPDATE identity.session SET environment='synthetic_demo' WHERE token_digest=$1", [parentDigest(session)]);
        assert.equal((await client.query("SELECT app.v2_is_pilot() AS pilot")).rows[0].pilot, false);
        const next = randomBytes(32).toString("hex");
        await client.query("SELECT identity.enter_linked_practice($1,$2,$3,$4)", [parentDigest(session), next, reset, current]);
        const firm = (await client.query("SELECT owner_digest FROM control_plane.identity_practice_company WHERE identity_tenant_id=$1", [firmKey])).rows[0].owner_digest;
        assert.notEqual(firm, before, "the firm has a new owner digest");
        assert.equal((await client.query("SELECT owner_digest FROM control_plane.identity_practice_credential WHERE token_digest=$1", [next])).rows[0].owner_digest, firm);
        assert.notEqual((await client.query("SELECT revoked_at FROM control_plane.practice_session WHERE token_digest=$1", [before])).rows[0].revoked_at, null,
          "the old owner digest is revoked");
      } finally { await client.query("ROLLBACK"); }
      assert.equal(await company(firmKey), before, "rolled back: the pilot firm keeps its owner digest");
    });
  } finally {
    operator?.release();
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    // As in P1b: pg-pool's end() resolves before its sockets close, so the server stop can terminate one. Teardown only.
    for (const pool of [identityPool, admin, control]) pool?.on("error", () => undefined);
    await Promise.all([identityPool?.end(), admin?.end(), control?.end()]);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
