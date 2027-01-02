// The app store reviewer's sign-in, on an isolated real PostgreSQL cluster with the same harness as P1b: real pilot
// first owners, signed in through the API's own provider, with a capturing email sender instead of the real one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { closeTestPools, freePort } from "../../packages/db/test/pool-test-utils.ts";
import { IdentityRepository } from "../../packages/db/dist/index.js";
import { PersistedAuthProvider, StoreReviewSignIn } from "../../apps/api/dist/auth/index.js";
import { inviteFirstOwner, inviteStoreReviewOwner } from "./pilot-operator.mjs";

const CODE = "48210735", REVIEWER = "reviewer@store.example", BUILDER = "owner@real-firm.example";
const DAY = 86_400_000;

test("store review sign-in real PostgreSQL: one address, one made-up firm, a set code, until its end time", { timeout: 300_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-store-review-"));
  const port = await freePort(61000, 100);
  const password = "store-review-isolated-test-only";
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
    const end = clock + 20 * DAY;
    const sent = [];
    const email = {
      assertRecipient(_address, environment) { if (environment !== "pilot_no_charge") throw new Error("not pilot"); },
      async deliver(message) { sent.push(message); return { environment: message.environment, externalActions: 1 }; },
    };
    const providerWith = review => new PersistedAuthProvider(new IdentityRepository(identityPool), "store-review-isolated-code-key-0123456789",
      email, "pilot_no_charge", () => clock, undefined, review);
    const reviewFor = (tenantId, until = end, address = REVIEWER, setCode = CODE) => {
      const review = StoreReviewSignIn.from("pilot_no_charge", { JOBGUARD_STORE_REVIEW_EMAIL: address, JOBGUARD_STORE_REVIEW_CODE: setCode,
        JOBGUARD_STORE_REVIEW_TENANT_ID: tenantId, JOBGUARD_STORE_REVIEW_UNTIL: new Date(until).toISOString() }, clock);
      assert.ok(review);
      return review;
    };
    const request = async (provider, address, purpose = "signin", invitationId) => {
      clock += 61_000;
      requests += 1;
      const before = sent.length;
      assert.deepEqual(await provider.requestCode({ email: address, purpose, ...(invitationId ? { invitationId } : {}), ip: `198.51.100.${requests % 200}` }), { accepted: true });
      return sent[before]?.code;
    };
    const refused = promise => assert.rejects(promise, error => error?.code === "INVALID_CODE");
    const openSessions = async () => (await admin.query("SELECT count(*)::int AS n FROM identity.session WHERE revoked_at IS NULL")).rows[0].n;

    const plain = providerWith(undefined);
    const join1 = async (firm, address, invite = inviteFirstOwner) => {
      const { firmKey, invitationId } = await invite(operator, firm, address);
      await plain.verifyCode(address, "invitation", await request(plain, address, "invitation", invitationId), invitationId);
      return firmKey;
    };
    const madeUp = await join1("Store review: Made Up Builders", REVIEWER, inviteStoreReviewOwner);
    const real = await join1("Real Builders", BUILDER);
    let provider = providerWith(reviewFor(madeUp));

    await t.test("the reviewer signs in with the set code, again and again, and nothing is emailed", async () => {
      const before = sent.length;
      for (let turn = 0; turn < 2; turn += 1) {
        await request(provider, REVIEWER);
        const session = await provider.verifyCode(REVIEWER, "signin", CODE);
        const principal = await provider.authenticate(session.sessionToken);
        assert.deepEqual((await provider.memberships(principal)).map(m => [m.tenantId, m.role]), [[madeUp, "owner"]]);
      }
      assert.equal(sent.length, before);
      const states = (await admin.query("SELECT DISTINCT delivery_state AS s FROM identity.challenge WHERE email=$1 AND purpose='signin'", [REVIEWER])).rows.map(r => r.s);
      assert.deepEqual(states, ["pending"], "no delivery is claimed");
    });

    await t.test("the ordinary limits stay: a fresh request each time, used once, five tries, one request a minute", async () => {
      await refused(provider.verifyCode(REVIEWER, "signin", CODE));
      await request(provider, REVIEWER);
      await assert.rejects(provider.requestCode({ email: REVIEWER, purpose: "signin", ip: "198.51.100.250" }), error => error?.code === "RATE_LIMITED");
      for (let attempt = 0; attempt < 5; attempt += 1) await refused(provider.verifyCode(REVIEWER, "signin", "99999999"));
      await refused(provider.verifyCode(REVIEWER, "signin", CODE));
    });

    await t.test("another builder's code is still random and emailed, and the set code never opens their account", async () => {
      const code = await request(provider, BUILDER);
      assert.match(code, /^\d{8}$/u);
      assert.notEqual(code, CODE);
      await refused(provider.verifyCode(BUILDER, "signin", CODE));
      const session = await provider.verifyCode(BUILDER, "signin", code);
      assert.deepEqual((await provider.memberships(await provider.authenticate(session.sessionToken))).map(m => m.tenantId), [real]);
    });

    await t.test("an address nobody invited gets no account from the setting", async () => {
      const stranger = StoreReviewSignIn.from("pilot_no_charge", { JOBGUARD_STORE_REVIEW_EMAIL: "stranger@store.example", JOBGUARD_STORE_REVIEW_CODE: CODE,
        JOBGUARD_STORE_REVIEW_TENANT_ID: madeUp, JOBGUARD_STORE_REVIEW_UNTIL: new Date(end).toISOString() });
      const other = providerWith(stranger);
      await request(other, "stranger@store.example");
      await refused(other.verifyCode("stranger@store.example", "signin", CODE));
    });

    await t.test("pointed at the wrong firm, the reviewer gets no session", async () => {
      const wrong = providerWith(reviewFor(real));
      await request(wrong, REVIEWER);
      const before = await openSessions();
      await refused(wrong.verifyCode(REVIEWER, "signin", CODE));
      assert.equal(await openSessions(), before);
      provider = providerWith(reviewFor(madeUp));
    });

    await t.test("the set code is not proof of a mailbox", async () => {
      await request(provider, REVIEWER);
      assert.equal(await provider.proveEmergencyMailbox(REVIEWER, CODE), undefined);
    });

    const open = async with_ => { await request(with_, REVIEWER); return with_.verifyCode(REVIEWER, "signin", CODE); };
    const revoked = async session => (await admin.query("SELECT revoked_at IS NOT NULL AS gone FROM identity.session WHERE token_digest=$1",
      [plain.digest(`session:${session.sessionToken}`)])).rows[0].gone;

    await t.test("a real builder's firm is refused even when every setting matches it, whatever it is called", async () => {
      const named = "ann@named.example", alike = await join1("Store review Builders", named);
      for (const [firm, address] of [[real, BUILDER], [alike, named]]) {
        const aimed = providerWith(reviewFor(firm, end, address));
        await request(aimed, address);
        await refused(aimed.verifyCode(address, "signin", CODE));
      }
      for (const role of ["jobguard_identity", "jobguard_runtime", "jobguard_infrastructure", "jobguard_worker"])
        assert.equal((await admin.query("SELECT has_function_privilege($1,'app.v2_pilot_invite_store_review_owner(text,text)','EXECUTE') OR has_table_privilege($1,'control_plane.v2_store_review_firm','INSERT') OR has_table_privilege($1,'control_plane.v2_store_review_activation','UPDATE') AS ok", [role])).rows[0].ok, false, role);
    });

    await t.test("switching it off or changing a setting ends its codes and sessions for good, even if nobody tried them meanwhile", async () => {
      for (const review of [undefined, reviewFor(madeUp, end, REVIEWER, "59317402"), reviewFor(madeUp, end - DAY), reviewFor(real)]) {
        const before = providerWith(reviewFor(madeUp));
        const untouched = await open(before), presented = await open(before);
        await request(before, REVIEWER);
        // The API restarts with the change. Nothing else happens before the old settings come back.
        const changed = providerWith(review);
        await changed.startStoreReview();
        assert.equal(await before.authenticate(presented.sessionToken), undefined, "a process still running the old settings stops too");
        const restored = providerWith(reviewFor(madeUp));
        await restored.startStoreReview();
        await refused(restored.verifyCode(REVIEWER, "signin", CODE));
        assert.equal(await restored.authenticate(untouched.sessionToken), undefined);
        assert.equal(await revoked(untouched), true);
        assert.equal(await before.authenticate((await open(restored)).sessionToken), undefined, "the old process can't use the new switching-on");
      }
      await assert.rejects(admin.query("UPDATE control_plane.v2_store_review_activation SET ended_at=NULL"), error => error.code === "55000");
    });

    await t.test("a plain restart with the same settings signs nobody out", async () => {
      provider = providerWith(reviewFor(madeUp));
      const session = await open(provider), again = providerWith(reviewFor(madeUp));
      assert.ok(await again.authenticate(session.sessionToken));
      assert.ok(await provider.authenticate(session.sessionToken));
      const off = providerWith(undefined);
      assert.equal(await off.authenticate(session.sessionToken), undefined);
      assert.equal(await revoked(session), true);
      assert.equal(await off.proveEmergencyMailbox(REVIEWER, CODE), undefined);
    });

    await t.test("an open session ends at once if the reviewer joins a second firm or stops being owner", async () => {
      const user = (await admin.query("SELECT user_id FROM identity.user_email WHERE email=$1", [REVIEWER])).rows[0].user_id;
      const second = randomUUID(), before = await open(provider);
      assert.ok(await provider.authenticate(before.sessionToken));
      await admin.query("INSERT INTO app.membership(tenant_id,account_id,id,identity_user_id,role) SELECT tenant_id,account_id,$2,$3,'owner' FROM app.membership WHERE tenant_id=$1 LIMIT 1", [real, second, user]);
      await admin.query("INSERT INTO identity.membership_locator(user_id,tenant_id,membership_id) VALUES($1,$2,$3)", [user, real, second]);
      assert.equal(await provider.authenticate(before.sessionToken), undefined);
      assert.equal(await revoked(before), true);
      await admin.query("UPDATE app.membership SET revoked_at=clock_timestamp() WHERE id=$1", [second]);
      const after = await open(provider);
      await admin.query("UPDATE app.membership SET role='admin' WHERE tenant_id=$1", [madeUp]);
      assert.equal(await provider.authenticate(after.sessionToken), undefined);
      await admin.query("UPDATE app.membership SET role='owner' WHERE tenant_id=$1", [madeUp]);
    });

    await t.test("at the end time its open session and the code already asked for both stop", async () => {
      clock = end - 200_000;
      const session = await open(provider);
      const { expires_at: expires } = (await admin.query("SELECT expires_at FROM identity.session WHERE token_digest=$1", [plain.digest(`session:${session.sessionToken}`)])).rows[0];
      assert.equal(expires.getTime(), end, "the session is never longer than the window");
      clock = end - 62_000;
      await request(provider, REVIEWER);
      clock = end;
      assert.equal(await provider.authenticate(session.sessionToken), undefined);
      await refused(provider.verifyCode(REVIEWER, "signin", CODE));
    });

    await t.test("after the end time the set code stops and the address gets an emailed code again", async () => {
      clock = end;
      const code = await request(provider, REVIEWER);
      assert.match(code ?? "", /^\d{8}$/u);
      if (code !== CODE) await refused(provider.verifyCode(REVIEWER, "signin", CODE));
      assert.ok(await provider.verifyCode(REVIEWER, "signin", code));
    });
  } finally {
    client?.release();
    operator?.release();
    await closeTestPools(identityPool, admin, control);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
