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
import { closeTestPools, freePort } from "../../packages/db/test/pool-test-utils.ts";
import { IdentityRepository } from "../../packages/db/dist/index.js";
import { IdentityApplication, PersistedAuthProvider } from "../../apps/api/dist/auth/index.js";
import { inviteFirstOwner } from "./pilot-operator.mjs";

const ORIGIN = "https://app.example", WORD = { version: "identity-delete-account.v1", confirm: "DELETE" };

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
    // What the page sends: the typed word and the address it showed, by default the signed-in person's own.
    const addressOf = async held => (await one("SELECT e.email FROM identity.session s JOIN identity.user_email e USING (user_id) WHERE s.token_digest=$1", [provider.digest(`session:${held.sessionToken}`)]))?.email;
    const remove = async (held, email) => app.deleteAccount({ ...WORD, email: email ?? await addressOf(held) ?? "gone@first.example" }, held);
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
      await assert.rejects(remove({ ...good, origin: "https://elsewhere.example" }), code("ORIGIN_FORBIDDEN"));
      await assert.rejects(app.deleteAccount({ ...WORD, email: A, confirm: "yes" }, good), error => error?.name === "ZodError");
      await assert.rejects(remove({ ...good, sessionToken: undefined }, A), code("UNAUTHENTICATED"));
      await assert.rejects(remove({ ...good, csrfToken: "wrong" }));
      assert.ok(await userOf(A));
      assert.equal(await liveMembers(firmA), 2);
    });

    await t.test("one of two owners leaves: their firm and the other owner carry on", async () => {
      const first = await signIn(B), second = await signIn(B), cara = await signIn(C), user = await userOf(B);
      const result = await remove(await credentials(first));
      assert.equal(result.version, "identity-account-deleted.v1");
      for (const session of [first, second]) await assert.rejects(app.session(session.sessionToken), code("UNAUTHENTICATED"));
      assert.equal(await liveMembers(firmB), 1);
      assert.deepEqual((await app.session(cara.sessionToken)).memberships.map(m => [m.tenantId, m.role]), [[firmB, "owner"]]);
      assert.deepEqual(await one("SELECT identity_user_id AS u, closed_tenant_ids AS closed FROM control_plane.v2_account_deletion WHERE id=$1", [result.receipt]), { u: user, closed: [] });
      assert.equal((await audits(firmB)).length, 1);
    });

    await t.test("the last owner leaves: the firm closes for everyone in it, with one audit entry", async () => {
      const site = await signIn("site@first.example"), anna = await signIn(A);
      const result = await remove(await credentials(anna));
      assert.equal(await liveMembers(firmA), 0);
      assert.deepEqual((await provider.memberships(await provider.authenticate(site.sessionToken))), []);
      assert.deepEqual((await one("SELECT closed_tenant_ids AS closed FROM control_plane.v2_account_deletion WHERE id=$1", [result.receipt])).closed, [firmA]);
      const entries = await audits(firmA);
      assert.equal(entries.length, 1);
      assert.match(JSON.stringify(entries[0].payload), /account_deleted_firm_closed/u);
      assert.ok(await one("SELECT 1 FROM app.account WHERE tenant_id=$1", [firmA]), "the firm's records are kept");
      const siteAgain = await signIn("site@first.example");
      assert.deepEqual((await app.session(siteAgain.sessionToken)).memberships, [], "a fresh sign-in doesn't reopen the firm");
    });

    await t.test("an invitation sent before the firm closed gives no access after it, however the membership is written", async () => {
      const open = await join1("Fifth Builders", "fay@fifth.example"), fay = await userOf("fay@fifth.example");
      const invite = async address => {
        const id = randomUUID();
        await admin.query(`INSERT INTO identity.invitation(id,environment,email,tenant_id,account_id,role,expires_at,issuer_user_id)
          SELECT $1,'pilot_no_charge',$2,tenant_id,account_id,'admin',now()+interval '2 days',$3 FROM app.membership WHERE tenant_id=$4`, [id, address, fay, open]);
        return id;
      };
      const redeem = async (address, id) => provider.verifyCode(address, "invitation", (await request(address, "invitation", id)) ?? "12345678", id);
      const gus = await invite("gus@fifth.example"), hal = await invite("hal@fifth.example"), kit = await invite("kit@fifth.example");
      await redeem("gus@fifth.example", gus);
      assert.equal(await liveMembers(open), 2, "the same kind of invitation works while the firm is open");
      // Hal signs in to another firm and deletes that account with this invitation still open.
      await join1("Sixth Builders", "hal@fifth.example");
      await remove(await credentials(await signIn("hal@fifth.example")));
      await assert.rejects(admin.query("UPDATE identity.invitation SET accepted_at=now() WHERE id=$1", [hal]), error => error.code === "55000");
      await remove(await credentials(await signIn("fay@fifth.example")));
      assert.equal(await liveMembers(open), 0);
      await assert.rejects(redeem("kit@fifth.example", kit), code("INVALID_CODE"));
      assert.equal(await liveMembers(open), 0);
      await assert.rejects(addMember(open, "lou@fifth.example", "owner"), error => error.message === "FIRM_CLOSED");
      const closed = error => error.message === "FIRM_CLOSED";
      await assert.rejects(admin.query("UPDATE app.membership SET revoked_at=NULL WHERE tenant_id=$1", [open]), closed);
      // Someone live in another firm can't be moved into the closed one, and nobody can look away from the check.
      const ike = await join1("Ninth Builders", "ike@ninth.example");
      await assert.rejects(admin.query("UPDATE app.membership SET tenant_id=$1, account_id=(SELECT id FROM app.account WHERE tenant_id=$1) WHERE tenant_id=$2", [open, ike]), closed);
      assert.equal(await liveMembers(ike), 1);
      const old = await admin.connect();
      try {
        await old.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await old.query("SELECT 1");
        await assert.rejects(old.query("INSERT INTO app.membership(tenant_id,account_id,id,identity_user_id,role) SELECT tenant_id,account_id,$2,identity_user_id,'admin' FROM app.membership WHERE tenant_id=$1 LIMIT 1", [ike, randomUUID()]),
          error => error.message === "MEMBERSHIP_NEEDS_READ_COMMITTED");
        await old.query("ROLLBACK");
      } finally { old.release(); }
      const before = sent.length;
      assert.deepEqual(await provider.requestCode({ email: `deleted-${hal}@deleted.invalid`, purpose: "signin", ip: "198.51.100.201" }), { accepted: true });
      assert.equal(sent.length, before);
    });

    await t.test("two owners deleting at once: the second one closes the firm", async () => {
      const M = "mia@seventh.example", N = "ned@seventh.example", firm = await join1("Seventh Builders", M);
      await addMember(firm, N, "owner");
      const held = [await credentials(await signIn(M)), await credentials(await signIn(N))];
      const gate = await admin.connect();
      try {
        await gate.query("BEGIN");
        await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,54))", [firm]);
        const both = Promise.all(held.map(each => remove(each)));
        both.catch(() => undefined);
        for (let tries = 0; (await one("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND NOT granted")).n < 2; tries += 1) {
          assert.ok(tries < 200, "both deletions wait for the firm");
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await gate.query("COMMIT");
        const receipts = (await both).map(result => result.receipt);
        const closed = (await rows("SELECT closed_tenant_ids AS closed FROM control_plane.v2_account_deletion WHERE id=ANY($1)", [receipts])).map(row => row.closed.length);
        assert.deepEqual(closed.sort(), [0, 1]);
      } finally { gate.release(); }
      assert.equal(await liveMembers(firm), 0);
      assert.equal((await audits(firm)).length, 2);
    });

    await t.test("a sign-in more than ten minutes old has to be done again first", async () => {
      const O = "ona@eighth.example", firm = await join1("Eighth Builders", O), old = await signIn(O), held = await credentials(old);
      const { sessionId } = await provider.authenticate(old.sessionToken);
      await admin.query("UPDATE identity.security_event SET created_at=now()-interval '11 minutes' WHERE subject_id=$1 AND event_type='session.issued'", [sessionId]);
      await assert.rejects(remove(held), code("ACCOUNT_DELETE_SIGN_IN_AGAIN"));
      assert.equal(await liveMembers(firm), 1);
      await remove(await credentials(await signIn(O)));
      assert.equal(await liveMembers(firm), 0);
      await assert.rejects(app.session(old.sessionToken), code("UNAUTHENTICATED"));
    });

    await t.test("the page's address must be the signed-in person's: another account signing in on that browser deletes nothing", async () => {
      const P = "pat@tenth.example", Q = "quin@eleventh.example", firmP = await join1("Tenth Builders", P), firmQ = await join1("Eleventh Builders", Q);
      await signIn(P);
      const quin = await credentials(await signIn(Q));
      await assert.rejects(remove(quin, P), code("ACCOUNT_DELETE_SIGN_IN_AGAIN"));
      assert.ok(await userOf(P));
      assert.ok(await userOf(Q));
      assert.deepEqual([await liveMembers(firmP), await liveMembers(firmQ)], [1, 1]);
      await remove(quin, "QUIN@eleventh.example");
      assert.equal(await liveMembers(firmQ), 0);
    });

    await t.test("an owner removed, demoted or run out while their deletion waits never closes the firm", async () => {
      const changes = [["removed", "revoked_at=clock_timestamp()"], ["run out", "expires_at=clock_timestamp()"], ["demoted", "role='admin'"]];
      for (const [index, [what, change]] of changes.entries()) {
        const R = `rae${index}@race.example`, S = `sol${index}@race.example`, firm = await join1(`Race Builders ${index}`, R);
        await addMember(firm, S, "admin");
        const held = await credentials(await signIn(R)), user = await userOf(R), gate = await admin.connect();
        try {
          // The gate holds the owner's row, not the firm's key, so the change lands after the deletion has read who is asking.
          await gate.query("BEGIN");
          await gate.query(`UPDATE app.membership SET ${change} WHERE tenant_id=$1 AND identity_user_id=$2`, [firm, user]);
          const waiting = remove(held);
          waiting.catch(() => undefined);
          for (let tries = 0; (await one("SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%v2_delete_own_account%' AND pid<>pg_backend_pid()")).n < 1; tries += 1) {
            assert.ok(tries < 200, `${what}: the deletion waits for the owner's row`);
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          await gate.query("COMMIT");
          if (what === "demoted") await waiting; else await assert.rejects(waiting, code("ACCOUNT_DELETE_SIGN_IN_AGAIN"), what);
        } finally { gate.release(); }
        assert.equal(await liveMembers(firm) >= 1, true, what);
        assert.deepEqual((await rows("SELECT 1 FROM control_plane.v2_account_deletion WHERE $1=ANY(closed_tenant_ids)", [firm])), [], what);
        assert.ok(await userOf(S));
        if (what === "demoted") continue;
        // Asked again, the person's sign-in goes and the firm stays open for the others.
        await remove(held);
        assert.equal(await userOf(R), undefined);
        assert.equal(await liveMembers(firm) >= 1, true, what);
      }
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
        assert.equal((await one("SELECT has_function_privilege($1,'identity.v2_delete_own_account(char,text)','EXECUTE') AS ok", [role])).ok, false, role);
    });

    await t.test("two taps at once delete once", async () => {
      const cara = await signIn(C), held = await credentials(cara);
      const taps = await Promise.allSettled([remove(held), remove(held)]);
      assert.deepEqual(taps.map(tap => tap.status).sort(), ["fulfilled", "rejected"]);
      assert.equal(taps.find(tap => tap.status === "rejected").reason.code, "UNAUTHENTICATED");
      assert.equal(await liveMembers(firmB), 0);
      assert.equal((await audits(firmB)).length, 2);
      assert.equal((await rows("SELECT 1 FROM control_plane.v2_account_deletion WHERE $1=ANY(closed_tenant_ids)", [firmB])).length, 1);
    });

    await t.test("someone in two firms is asked to get in touch, and nothing changes", async () => {
      const D = "dee@third.example", firmD = await join1("Third Builders", D), firmE = await join1("Fourth Builders", "eve@fourth.example");
      const dee = await signIn(D), held = await credentials(dee);
      await addMember(firmE, D, "site");
      await assert.rejects(remove(held), code("ACCOUNT_DELETE_NEEDS_HELP"));
      assert.ok(await userOf(D));
      assert.equal(await liveMembers(firmD), 1);
      // An old link to a firm they have since left doesn't count.
      await admin.query("UPDATE app.membership SET revoked_at=now() WHERE tenant_id=$1 AND identity_user_id=$2", [firmE, await userOf(D)]);
      await remove(held);
      assert.equal(await liveMembers(firmD), 0);
      assert.equal(await liveMembers(firmE), 1);
    });
  } finally {
    client?.release();
    operator?.release();
    await closeTestPools(identityPool, admin, control);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
