// Deleting your own account (2398), on an isolated real PostgreSQL cluster with the same harness as P1b: real pilot
// first owners, signed in through the API's own provider, with a capturing email sender instead of the real one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { IdentityRepository } from "../../packages/db/dist/index.js";
import { IdentityApplication, PersistedAuthProvider } from "../../apps/api/dist/auth/index.js";
import { inviteFirstOwner } from "./pilot-operator.mjs";

const ORIGIN = "https://app.example", DELETE = { version: "identity-delete-account.v1", confirm: "DELETE" };

test("account deletion real PostgreSQL: the signed-in person only, everywhere at once, and nobody else", { timeout: 300_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-account-delete-"));
  const port = await freePort(61000, 100);
  const password = "account-delete-isolated-test-only";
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
    await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");
    identityPool = new Pool({ ...connection, max: 4, options: "-c role=jobguard_identity" });
    let clock = Date.now(), requests = 0;
    const sent = [];
    const email = {
      assertRecipient(_address, environment) { if (environment !== "pilot_no_charge") throw new Error("not pilot"); },
      async deliver(message) { sent.push(message); return { environment: message.environment, externalActions: 1 }; },
    };
    const provider = new PersistedAuthProvider(new IdentityRepository(identityPool), "account-delete-isolated-code-key-0123456789",
      email, "pilot_no_charge", () => clock);
    const app = new IdentityApplication(provider, ORIGIN);
    const request = async (address, purpose = "signin", invitationId) => {
      clock += 61_000;
      requests += 1;
      const before = sent.length;
      await provider.requestCode({ email: address, purpose, ...(invitationId ? { invitationId } : {}), ip: `198.51.100.${requests % 200}` });
      return sent[before]?.code;
    };
    const signIn = async address => provider.verifyCode(address, "signin", await request(address));
    const credentials = async session => ({ sessionToken: session.sessionToken, origin: ORIGIN, csrfToken: (await app.session(session.sessionToken)).csrfToken });
    const code = expected => error => error?.code === expected;
    const rows = async (sql, values = []) => (await admin.query(sql, values)).rows;
    const one = async (sql, values) => (await rows(sql, values))[0];
    const userOf = async address => (await one("SELECT user_id FROM identity.user_email WHERE email=$1", [address]))?.user_id;
    const join1 = async (firm, address) => {
      const { firmKey, invitationId } = await inviteFirstOwner(operator, firm, address);
      await provider.verifyCode(address, "invitation", await request(address, "invitation", invitationId), invitationId);
      return firmKey;
    };
    // A second person in a firm, written as the migration owner: the pilot has no screen that adds one yet.
    const addMember = async (tenant, address, role) => {
      const known = await userOf(address), user = known ?? randomUUID(), member = randomUUID();
      if (!known) {
        await admin.query("INSERT INTO identity.identity_user(id) VALUES($1)", [user]);
        await admin.query("INSERT INTO identity.user_email(email,user_id) VALUES($1,$2)", [address, user]);
      }
      await admin.query("INSERT INTO app.membership(tenant_id,account_id,id,identity_user_id,role) SELECT tenant_id,account_id,$2,$3,$4 FROM app.membership WHERE tenant_id=$1 LIMIT 1", [tenant, member, user, role]);
      await admin.query("INSERT INTO identity.membership_locator(user_id,tenant_id,membership_id) VALUES($1,$2,$3)", [user, tenant, member]);
      return member;
    };
    const liveMembers = async tenant => (await rows("SELECT id FROM app.membership WHERE tenant_id=$1 AND revoked_at IS NULL", [tenant])).length;
    const audits = async tenant => rows("SELECT payload FROM app.audit_event WHERE tenant_id=$1 AND event_type='membership.removed'", [tenant]);

    const A = "anna@first.example", B = "bob@second.example", C = "cara@second.example";
    const firmA = await join1("First Builders", A), firmB = await join1("Second Builders", B);
    await addMember(firmA, "site@first.example", "site");
    await addMember(firmB, C, "owner");

    await t.test("it needs the right site, the typed word, a sign-in and its own page token", async () => {
      const session = await signIn(A), good = await credentials(session);
      await assert.rejects(app.deleteAccount(DELETE, { ...good, origin: "https://elsewhere.example" }), code("ORIGIN_FORBIDDEN"));
      await assert.rejects(app.deleteAccount({ ...DELETE, confirm: "yes" }, good), error => error?.name === "ZodError");
      await assert.rejects(app.deleteAccount(DELETE, { ...good, sessionToken: undefined }), code("UNAUTHENTICATED"));
      await assert.rejects(app.deleteAccount(DELETE, { ...good, csrfToken: "wrong" }));
      assert.ok(await userOf(A));
      assert.equal(await liveMembers(firmA), 2);
    });

    await t.test("one of two owners leaves: their firm and the other owner carry on", async () => {
      const first = await signIn(B), second = await signIn(B), cara = await signIn(C), user = await userOf(B);
      const result = await app.deleteAccount(DELETE, await credentials(first));
      assert.equal(result.version, "identity-account-deleted.v1");
      for (const session of [first, second]) await assert.rejects(app.session(session.sessionToken), code("UNAUTHENTICATED"));
      assert.equal(await liveMembers(firmB), 1);
      assert.deepEqual((await app.session(cara.sessionToken)).memberships.map(m => [m.tenantId, m.role]), [[firmB, "owner"]]);
      assert.deepEqual(await one("SELECT identity_user_id AS u, closed_tenant_ids AS closed FROM control_plane.v2_account_deletion WHERE id=$1", [result.receipt]), { u: user, closed: [] });
      assert.equal((await audits(firmB)).length, 1);
    });

    await t.test("the last owner leaves: the firm closes for everyone in it, with one audit entry", async () => {
      const site = await signIn("site@first.example"), anna = await signIn(A);
      const result = await app.deleteAccount(DELETE, await credentials(anna));
      assert.equal(await liveMembers(firmA), 0);
      assert.deepEqual((await provider.memberships(await provider.authenticate(site.sessionToken))), []);
      assert.deepEqual((await one("SELECT closed_tenant_ids AS closed FROM control_plane.v2_account_deletion WHERE id=$1", [result.receipt])).closed, [firmA]);
      const entries = await audits(firmA);
      assert.equal(entries.length, 1);
      assert.match(JSON.stringify(entries[0].payload), /account_deleted_firm_closed/u);
      assert.ok(await one("SELECT 1 FROM app.account WHERE tenant_id=$1", [firmA]), "the firm's records are kept");
    });

    await t.test("the address is gone from every sign-in table, and the invitation keeps its other details", async () => {
      for (const address of [A, B]) {
        for (const table of ["user_email", "challenge", "invitation"])
          assert.equal((await rows(`SELECT 1 FROM identity.${table} WHERE email=$1`, [address])).length, 0, `${table} ${address}`);
      }
      const invitation = await one("SELECT id,email,role,accepted_at FROM identity.invitation WHERE tenant_id=$1", [firmA]);
      assert.equal(invitation.email, `deleted-${invitation.id}@deleted.invalid`);
      assert.equal(invitation.role, "owner");
      assert.ok(invitation.accepted_at);
    });

    await t.test("signing in again with the old address gives no account", async () => {
      const again = await request(A);
      await assert.rejects(provider.verifyCode(A, "signin", again ?? "12345678"), code("INVALID_CODE"));
      assert.equal(await userOf(A), undefined);
    });

    await t.test("an invitation still can't be changed any other way, and no app login can change one or read the log", async () => {
      const { id } = await one("SELECT id FROM identity.invitation WHERE tenant_id=$1", [firmB]);
      for (const change of ["email='other@second.example'", "email='deleted-other@deleted.invalid'", "expires_at=now()+interval '1 day'"])
        await assert.rejects(admin.query(`UPDATE identity.invitation SET ${change} WHERE id=$1`, [id]), error => error.code === "55000");
      await assert.rejects(identityPool.query("UPDATE identity.invitation SET email=email WHERE id=$1", [id]), error => error.code === "42501");
      await assert.rejects(identityPool.query("SELECT 1 FROM control_plane.v2_account_deletion"), error => error.code === "42501");
      await assert.rejects(admin.query("DELETE FROM control_plane.v2_account_deletion"));
      for (const role of ["jobguard_runtime", "jobguard_infrastructure", "jobguard_worker"])
        assert.equal((await one("SELECT has_function_privilege($1,'identity.v2_delete_own_account(char)','EXECUTE') AS ok", [role])).ok, false, role);
    });

    await t.test("two taps at once delete once", async () => {
      const cara = await signIn(C), held = await credentials(cara);
      const taps = await Promise.allSettled([app.deleteAccount(DELETE, held), app.deleteAccount(DELETE, held)]);
      assert.deepEqual(taps.map(tap => tap.status).sort(), ["fulfilled", "rejected"]);
      assert.equal(taps.find(tap => tap.status === "rejected").reason.code, "UNAUTHENTICATED");
      assert.equal(await liveMembers(firmB), 0);
      assert.equal((await audits(firmB)).length, 2);
      assert.equal((await rows("SELECT 1 FROM control_plane.v2_account_deletion")).length, 3);
    });

    await t.test("someone in two firms is asked to get in touch, and nothing changes", async () => {
      const D = "dee@third.example", firmD = await join1("Third Builders", D), firmE = await join1("Fourth Builders", "eve@fourth.example");
      const dee = await signIn(D), held = await credentials(dee);
await addMember(firmE, D, "site");
      await assert.rejects(app.deleteAccount(DELETE, held), code("ACCOUNT_DELETE_NEEDS_HELP"));
      assert.ok(await userOf(D));
      assert.equal(await liveMembers(firmD), 1);
    });
  } finally {
    client?.release();
    operator?.release();
    await identityPool?.end();
    await admin?.end();
    await control?.end();
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
