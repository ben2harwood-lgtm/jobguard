// P1b (migrations 2274 and 2275): pilot identity and first-owner redemption, on an isolated real PostgreSQL
// cluster. It never touches the launcher's rehearsal database. Sign-in runs through the API's own
// PersistedAuthProvider as the identity login, with a capturing email sender instead of the provider.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import EmbeddedPostgres from "../../packages/db/node_modules/embedded-postgres/dist/index.js";
import { Pool } from "../../packages/db/node_modules/pg/esm/index.mjs";
import { freePort } from "../../packages/db/test/pool-test-utils.ts";
import { IdentityRepository } from "../../packages/db/dist/index.js";
import { PersistedAuthProvider } from "../../apps/api/dist/auth/index.js";
import { inviteFirstOwner, invitationLink, reinviteFirstOwner, revokeFirstOwnerInvite } from "./pilot-operator.mjs";

const PRACTICE_TENANT = "11111111-1111-4111-8111-111111111111";
const migration = name => readFile(new URL(`../../packages/db/migrations/${name}.sql`, import.meta.url), "utf8");
const enter = { version: "linked-practice-company.v1", action: "enter" };

// A provider like the API's pilot one: environment pilot_no_charge, codes captured instead of sent.
function pilotProvider(identityPool) {
  const codes = new Map();
  let clock = Date.now();
  const email = {
    assertRecipient(address, environment) { if (environment !== "pilot_no_charge") throw new Error("not pilot"); },
    async deliver(message) { codes.set(message.email, message.code); return { environment: message.environment, externalActions: 1 }; },
  };
  // Each request moves the provider's clock past the 60-second resend window.
  const provider = new PersistedAuthProvider(new IdentityRepository(identityPool), "p1b-isolated-code-key-0123456789abcdef",
    email, "pilot_no_charge", () => clock);
  let requests = 0;
  // The code sent for this request, or undefined when nothing was sent (the answer is { accepted: true } either way).
  const request = async (address, purpose, invitationId) => {
    clock += 61_000;
    requests += 1;
    const key = address.trim().toLowerCase().normalize("NFC");
    codes.delete(key);
    const answer = await provider.requestCode({ email: address, purpose, ...(invitationId ? { invitationId } : {}), ip: `198.51.100.${requests % 200}` });
    assert.deepEqual(answer, { accepted: true });
    return codes.get(key);
  };
  const signIn = async (address, purpose, invitationId) => {
    // Nothing sent: a guessed code, which must be refused.
    const code = await request(address, purpose, invitationId) ?? "00000000";
    return provider.verifyCode(address, purpose, code, invitationId);
  };
  // A request after `advance` ms: its answer (accepted or RATE_LIMITED) and whether a code was sent.
  const timed = async (address, purpose, advance, invitationId) => {
    clock += advance;
    requests += 1;
    const key = address.trim().toLowerCase().normalize("NFC");
    codes.delete(key);
    try {
      await provider.requestCode({ email: address, purpose, ...(invitationId ? { invitationId } : {}), ip: `198.51.100.${requests % 200}` });
      return codes.has(key) ? "sent" : "accepted, nothing sent";
    } catch (error) {
      if (error?.code !== "RATE_LIMITED") throw error;
      return "RATE_LIMITED";
    }
  };
  return { provider, request, signIn, timed };
}

test("P1b real PostgreSQL: pilot first-owner invitation, redemption and linked practice", { timeout: 300_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "jobguard-p1b-"));
  const port = await freePort(60600, 100);
  const password = "p1b-isolated-test-only";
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
    // The pilot runs 2001 whole (P1c); this cluster has only the shared migrations, so retarget the one linked-practice
    // routine this test enters exactly as 2001 does (its database fence), as isolated test-administrator setup.
    const parent = (await client.query("SELECT pg_get_functiondef('app.linked_practice_parent(text)'::regprocedure) AS d")).rows[0].d;
    await client.query(parent.replace("'jobguard_synthetic_demo'", "'jobguard_v2_local'"));
    // The identity login, as the API uses it.
    identityPool = new Pool({ ...connection, max: 4, options: "-c role=jobguard_identity" });
    const pilot = pilotProvider(identityPool);
    const identityMemberships = async userId => (await admin.query(
      "SELECT tenant_id, account_id, role FROM app.membership WHERE identity_user_id=$1 ORDER BY tenant_id", [userId])).rows;
    const userOf = async sessionToken => (await admin.query("SELECT user_id, environment FROM identity.session WHERE token_digest=$1",
      [pilot.provider.digest(`session:${sessionToken}`)])).rows[0];

    await t.test("rehearsal (no pilot marker) keeps 0111's rules and refuses the operator", async () => {
      assert.equal((await client.query("SELECT app.v2_is_pilot() AS p")).rows[0].p, false);
      await assert.rejects(inviteFirstOwner(operator, "Rehearsal Firm", "owner@rehearsal.example"), /V2_PILOT_ONLY/u);
      await assert.rejects(client.query(`INSERT INTO identity.challenge(id,email,purpose,digest,requested_at,expires_at)
        VALUES (gen_random_uuid(),'real@example.com','signin',repeat('a',64),now(),now()+interval '1 minute')`), /V2_PILOT_ONLY_REAL_EMAIL/u);
      await client.query("BEGIN");
      try {
        await client.query("INSERT INTO identity.identity_user(id) VALUES ('7a000000-0000-4000-8000-000000000001')");
        await assert.rejects(client.query(`INSERT INTO identity.session(id,user_id,environment,token_digest,csrf_token,expires_at)
          VALUES (gen_random_uuid(),'7a000000-0000-4000-8000-000000000001','pilot_no_charge',repeat('b',64),'x',now()+interval '1 hour')`),
        /V2_PILOT_ONLY_ENVIRONMENT/u);
      } finally { await client.query("ROLLBACK"); }
      await assert.rejects(client.query(`INSERT INTO identity.challenge(id,email,purpose,digest,requested_at,expires_at,delivery_state)
        VALUES (gen_random_uuid(),'x@demo.invalid','signin',repeat('a',64),now(),now()+interval '1 minute','provider_accepted')`),
      /V2_PILOT_ONLY_DELIVERY_STATE/u);
    });

    await client.query("INSERT INTO app.v2_deployment(mode) VALUES ('pilot')");

    await t.test("grants: only the migration role can invite; nobody else writes an operator invitation", async () => {
      const grants = (await client.query(`SELECT has_function_privilege('jobguard_runtime', f, 'EXECUTE') AS runtime,
          has_function_privilege('jobguard_identity', f, 'EXECUTE') AS identity,
          has_function_privilege('jobguard_migration', f, 'EXECUTE') AS migration, pg_get_userbyid(p.proowner) AS owner, p.prosecdef
        FROM (SELECT 'app.v2_pilot_invite_first_owner(text,text)'::regprocedure AS f) x JOIN pg_proc p ON p.oid=x.f`)).rows[0];
      assert.deepEqual(grants, { runtime: false, identity: false, migration: true, owner: "jobguard_migration", prosecdef: true });
      for (const fn of ["app.v2_pilot_reinvite_first_owner(uuid,text)", "app.v2_pilot_revoke_first_owner_invite(uuid)"]) {
        const row = (await client.query(`SELECT has_function_privilege('jobguard_runtime', $1::regprocedure, 'EXECUTE') AS runtime,
          has_function_privilege('jobguard_identity', $1::regprocedure, 'EXECUTE') AS identity,
          has_function_privilege('jobguard_migration', $1::regprocedure, 'EXECUTE') AS migration`, [fn])).rows[0];
        assert.deepEqual(row, { runtime: false, identity: false, migration: true }, fn);
      }
      // The code scope is the identity login's question; nobody else needs it.
      assert.equal((await client.query("SELECT has_function_privilege('jobguard_identity','identity.v2_pilot_code_allowed(text,text,uuid)','EXECUTE') AS ok")).rows[0].ok, true);
      assert.equal((await client.query("SELECT has_function_privilege('jobguard_runtime','identity.v2_pilot_code_allowed(text,text,uuid)','EXECUTE') AS ok")).rows[0].ok, false);
      for (const fn of ["identity.v2_pilot_redeem_first_owner(identity.challenge,identity.invitation,uuid)",
        "app.v2_pilot_linked_practice_allowed(uuid,uuid)", "control_plane.v2_pilot_write_owner_invite(uuid,uuid,text)"]) {
        for (const role of ["jobguard_runtime", "jobguard_identity", "jobguard_session_lookup"]) {
          assert.equal((await client.query("SELECT has_function_privilege($1,$2::regprocedure,'EXECUTE') AS ok", [role, fn])).rows[0].ok, false, `${role} ${fn}`);
        }
      }
      for (const role of ["jobguard_runtime", "jobguard_identity"]) {
        await client.query("BEGIN");
        try {
          await client.query(`SET LOCAL ROLE ${role}`);
          await assert.rejects(client.query("SELECT * FROM app.v2_pilot_invite_first_owner('Grant Firm','owner@grant.example')"),
            error => error.code === "42501");
        } finally { await client.query("ROLLBACK"); }
      }
      // Runtime holds no privilege on the invitation table at all.
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE jobguard_runtime");
        await assert.rejects(client.query("UPDATE identity.invitation SET issuer_kind='pilot_operator'"), error => error.code === "42501");
      } finally { await client.query("ROLLBACK"); }
      // Even the owning role cannot write pilot_operator outside the operator function, or change an issuer_kind.
      const firm = await inviteFirstOwner(operator, "Grant Firm", "owner@grant.example");
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE jobguard_migration");
        await assert.rejects(client.query(`INSERT INTO identity.invitation(environment,id,email,tenant_id,account_id,role,expires_at,issuer_user_id,issuer_kind)
          SELECT 'pilot_no_charge',gen_random_uuid(),'second@grant.example',tenant_id,account_id,'owner',now()+interval '1 day',NULL,'pilot_operator'
          FROM identity.invitation WHERE id=$1`, [firm.invitationId]), error => error.code === "42501" && /V2_PILOT_OPERATOR_ONLY/u.test(error.message));
      } finally { await client.query("ROLLBACK"); }
      // 0111's guard already freezes an open invitation; 2275 also refuses an issuer_kind change on acceptance.
      await assert.rejects(client.query("UPDATE identity.invitation SET issuer_kind='member' WHERE id=$1", [firm.invitationId]),
        error => error.code === "55000");
      await assert.rejects(client.query("UPDATE identity.invitation SET accepted_at=now(), issuer_kind='member' WHERE id=$1", [firm.invitationId]),
        error => error.code === "42501" && /V2_PILOT_ISSUER_IMMUTABLE/u.test(error.message));
      // Plan check 1: a member invitation can never carry the owner role.
      await assert.rejects(client.query(`INSERT INTO identity.invitation(environment,id,email,tenant_id,account_id,role,expires_at,issuer_user_id)
        SELECT 'synthetic_demo',gen_random_uuid(),'x@grant.example',tenant_id,account_id,'owner',now()+interval '1 day',gen_random_uuid()
        FROM identity.invitation WHERE id=$1`, [firm.invitationId]), error => error.code === "23514");
    });

    await t.test("the operator invites a first owner; the owner signs in, is the firm's owner, and is linked to practice", async () => {
      const { firmKey, invitationId } = await inviteFirstOwner(operator, "  Smith Builders ", "Owner@Smith.Example");
      assert.equal(invitationLink("https://pilot.example", invitationId), `https://pilot.example/sign-in?invitationId=${invitationId}`);
      assert.throws(() => invitationLink("http://pilot.example", invitationId), /https/u);
      const invitation = (await admin.query("SELECT * FROM identity.invitation WHERE id=$1", [invitationId])).rows[0];
      assert.equal(invitation.email, "owner@smith.example");
      assert.equal(invitation.tenant_id, firmKey);
      assert.deepEqual([invitation.role, invitation.issuer_kind, invitation.issuer_user_id, invitation.environment, invitation.accepted_at],
        ["owner", "pilot_operator", null, "pilot_no_charge", null]);
      const hours = (new Date(invitation.expires_at) - Date.now()) / 3_600_000;
      assert.ok(hours > 71.9 && hours <= 72, `expires in ${hours} hours`);
      assert.equal((await admin.query("SELECT name FROM app.account WHERE tenant_id=$1", [firmKey])).rows[0].name, "Smith Builders");
      assert.deepEqual((await admin.query("SELECT kind, state FROM control_plane.v2_pilot_owner_invite_delivery WHERE invitation_id=$1", [invitationId])).rows,
        [{ kind: "pilot_first_owner", state: "pending" }]);
      const audit = (await admin.query("SELECT to_jsonb(a)::text AS row, email_sha256 FROM control_plane.v2_pilot_audit a WHERE invitation_id=$1", [invitationId])).rows;
      assert.equal(audit.length, 1);
      assert.doesNotMatch(audit[0].row, /smith\.example/iu, "the audit row never holds the address");

      const session = await pilot.signIn("owner@smith.example", "invitation", invitationId);
      const { user_id: userId, environment } = await userOf(session.sessionToken);
      assert.equal(environment, "pilot_no_charge");
      assert.deepEqual(await identityMemberships(userId), [{ tenant_id: firmKey, account_id: invitation.account_id, role: "owner" }]);
      assert.equal((await admin.query("SELECT delivery_state FROM identity.challenge WHERE invitation_id=$1", [invitationId])).rows[0].delivery_state, "provider_accepted");
      const owner = (await admin.query("SELECT * FROM control_plane.v2_pilot_first_owner WHERE invitation_id=$1", [invitationId])).rows[0];
      assert.deepEqual([owner.tenant_id, owner.identity_user_id], [firmKey, userId]);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM control_plane.v2_pilot_audit WHERE invitation_id=$1 AND event_type='v2.pilot.first_owner_redeemed'", [invitationId])).rows[0].n, 1);
      assert.notEqual((await admin.query("SELECT accepted_at FROM identity.invitation WHERE id=$1", [invitationId])).rows[0].accepted_at, null);

      // Design change B: the owner's real session enters linked practice for this firm and no other.
      const credential = randomBytes(32).toString("hex");
      await identityPool.query("SELECT identity.enter_linked_practice($1,$2,$3,$4)",
        [pilot.provider.digest(`session:${session.sessionToken}`), credential, enter, null]);
      const link = (await admin.query("SELECT identity_tenant_id, membership_id FROM control_plane.identity_practice_credential WHERE token_digest=$1", [credential])).rows[0];
      assert.deepEqual(link, { identity_tenant_id: firmKey, membership_id: owner.membership_id });
      const allowed = async (tenant, membership) => (await client.query("SELECT app.v2_pilot_linked_practice_allowed($1,$2) AS ok", [tenant, membership])).rows[0].ok;
      assert.equal(await allowed(firmKey, owner.membership_id), true);
      assert.equal(await allowed(firmKey, PRACTICE_TENANT), false);
      assert.equal(await allowed(PRACTICE_TENANT, owner.membership_id), false);

      // Second redemption of the same invitation: refused, nothing added.
      await assert.rejects(pilot.signIn("owner@smith.example", "invitation", invitationId), { code: "INVALID_CODE" });
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.membership WHERE tenant_id=$1", [firmKey])).rows[0].n, 1);
      // Now the firm has an owner: the operator refuses another invitation for it, by name or by key.
      await assert.rejects(inviteFirstOwner(operator, "smith builders", "other@smith.example"), /V2_PILOT_FIRM_NAME_TAKEN/u);
      await assert.rejects(reinviteFirstOwner(operator, firmKey, "other@smith.example"), /V2_PILOT_FIRM_HAS_MEMBERS/u);
      await assert.rejects(revokeFirstOwnerInvite(operator, invitationId), /V2_PILOT_INVITE_NOT_OPEN/u);
      // The owner is a known user now, so a sign-in code is sent to them.
      assert.match(await pilot.request("owner@smith.example", "signin") ?? "", /^\d{8}$/u);
    });

    await t.test("a firm name is used once; a re-invite by key voids the earlier invitation, and only the latest redeems", async () => {
      const first = await inviteFirstOwner(operator, "Jones Roofing", "first@jones.example");
      // Two businesses with the same name never share a firm: the second is refused, not merged.
      await assert.rejects(inviteFirstOwner(operator, "JONES ROOFING", "other@jones-two.example"), /V2_PILOT_FIRM_NAME_TAKEN/u);
      const second = await reinviteFirstOwner(operator, first.firmKey, "second@jones.example");
      assert.equal(second.firmKey, first.firmKey);
      assert.deepEqual((await admin.query("SELECT reason FROM control_plane.v2_pilot_invite_revocation WHERE invitation_id=$1", [first.invitationId])).rows,
        [{ reason: "reinvited" }]);
      // The voided invitation gets no code, and a verified challenge for it is not redeemed.
      assert.equal(await pilot.request("first@jones.example", "invitation", first.invitationId), undefined);
      await assert.rejects(pilot.signIn("first@jones.example", "invitation", first.invitationId), { code: "INVALID_CODE" });
      await client.query("BEGIN");
      try {
        await client.query("ALTER TABLE identity.challenge DISABLE TRIGGER v2_pilot_challenge_scope");
        const challenge = (await client.query(`INSERT INTO identity.challenge(id,email,purpose,invitation_id,digest,requested_at,expires_at,consumed_at,verified)
          VALUES (gen_random_uuid(),'first@jones.example','invitation',$1,repeat('e',64),now(),now()+interval '10 minutes',now(),true) RETURNING id`, [first.invitationId])).rows[0].id;
        await client.query("SET LOCAL ROLE jobguard_identity");
        assert.equal((await client.query("SELECT identity.provision_verified_challenge($1) AS u", [challenge])).rows[0].u, null);
      } finally { await client.query("ROLLBACK"); }
      await pilot.signIn("second@jones.example", "invitation", second.invitationId);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.membership WHERE tenant_id=$1", [first.firmKey])).rows[0].n, 1);
      assert.equal((await admin.query("SELECT accepted_at FROM identity.invitation WHERE id=$1", [first.invitationId])).rows[0].accepted_at, null);
    });

    await t.test("the operator revokes a mis-addressed invitation; it can't be redeemed, and the firm can be re-invited", async () => {
      const { firmKey, invitationId } = await inviteFirstOwner(operator, "Typo Builders", "wrong@typo.example");
      await revokeFirstOwnerInvite(operator, invitationId);
      await assert.rejects(revokeFirstOwnerInvite(operator, invitationId), /V2_PILOT_INVITE_NOT_OPEN/u);
      await assert.rejects(revokeFirstOwnerInvite(operator, randomUUID()), /V2_PILOT_INVITE_NOT_OPEN/u);
      assert.equal(await pilot.request("wrong@typo.example", "invitation", invitationId), undefined);
      await assert.rejects(pilot.signIn("wrong@typo.example", "invitation", invitationId), { code: "INVALID_CODE" });
      assert.deepEqual((await admin.query(`SELECT event_type FROM control_plane.v2_pilot_audit WHERE invitation_id=$1 ORDER BY recorded_at`, [invitationId])).rows
        .map(row => row.event_type), ["v2.pilot.first_owner_invited", "v2.pilot.first_owner_invite_revoked"]);
      const again = await reinviteFirstOwner(operator, firmKey, "right@typo.example");
      await pilot.signIn("right@typo.example", "invitation", again.invitationId);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.membership WHERE tenant_id=$1", [firmKey])).rows[0].n, 1);
      await assert.rejects(reinviteFirstOwner(operator, randomUUID(), "right@typo.example"), /V2_PILOT_FIRM_UNKNOWN/u);
    });

    await t.test("two concurrent redemptions: exactly one wins", async () => {
      const { firmKey, invitationId } = await inviteFirstOwner(operator, "Race Firm", "race@race.example");
      const challenges = [];
      for (let n = 0; n < 2; n += 1) {
        challenges.push((await admin.query(`INSERT INTO identity.challenge(id,email,purpose,invitation_id,digest,requested_at,expires_at,consumed_at,verified)
          VALUES (gen_random_uuid(),'race@race.example','invitation',$1,repeat('c',64),now(),now()+interval '10 minutes',now(),true) RETURNING id`, [invitationId])).rows[0].id);
      }
      const results = await Promise.allSettled(challenges.map(async id => {
        const racer = await identityPool.connect();
        try {
          await racer.query("BEGIN");
          const { rows: [row] } = await racer.query("SELECT identity.provision_verified_challenge($1) AS u", [id]);
          await new Promise(resolve => setTimeout(resolve, 200));
          await racer.query("COMMIT");
          return row.u;
        } catch (error) { await racer.query("ROLLBACK"); throw error; } finally { racer.release(); }
      }));
      const winners = results.filter(r => r.status === "fulfilled" && r.value !== null);
      assert.equal(winners.length, 1, JSON.stringify(results.map(r => r.status === "fulfilled" ? r.value : r.reason.message)));
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.membership WHERE tenant_id=$1", [firmKey])).rows[0].n, 1);
    });

    await t.test("expired, mismatched and lookalike addresses are refused; a case variant is the same address", async () => {
      const { firmKey, invitationId } = await inviteFirstOwner(operator, "Lookalike Ltd", "jo@lookalike.example");
      for (const other of ["jo+x@lookalike.example", "jo@lookalike.example.", "j\u043e@lookalike.example", "joe@lookalike.example"]) {
        // Refused either by the API's address check (a trailing dot) or by the exact match (INVALID_CODE).
        await assert.rejects(pilot.signIn(other, "invitation", invitationId), error => error.code === "INVALID_CODE" || error.name === "ZodError", other);
      }
      // A decomposed form never reaches the table: the shape check requires NFC (and, in pilot, no user has that
      // address, so the code scope refuses it first).
      await assert.rejects(admin.query(`INSERT INTO identity.challenge(id,email,purpose,digest,requested_at,expires_at)
        VALUES (gen_random_uuid(),$1,'signin',repeat('a',64),now(),now()+interval '1 minute')`, ["jose\u0301@lookalike.example"]),
        error => ["23514", "42501"].includes(error.code));
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.membership WHERE tenant_id=$1", [firmKey])).rows[0].n, 0);
      // Expired: the same invitation, its expiry moved into the past by the test administrator in a rolled-back transaction.
      const challenge = (await admin.query(`INSERT INTO identity.challenge(id,email,purpose,invitation_id,digest,requested_at,expires_at,consumed_at,verified)
        VALUES (gen_random_uuid(),'jo@lookalike.example','invitation',$1,repeat('d',64),now(),now()+interval '10 minutes',now(),true) RETURNING id`, [invitationId])).rows[0].id;
      await client.query("BEGIN");
      try {
        await client.query("ALTER TABLE identity.invitation DISABLE TRIGGER invitation_immutable");
        await client.query("UPDATE identity.invitation SET expires_at=now()-interval '1 second' WHERE id=$1", [invitationId]);
        await client.query("ALTER TABLE identity.invitation ENABLE TRIGGER invitation_immutable");
        await client.query("SET LOCAL ROLE jobguard_identity");
        assert.equal((await client.query("SELECT identity.provision_verified_challenge($1) AS u", [challenge])).rows[0].u, null);
      } finally { await client.query("ROLLBACK"); }
      const session = await pilot.signIn("JO@Lookalike.Example", "invitation", invitationId);
      const { user_id: userId } = await userOf(session.sessionToken);
      assert.deepEqual((await identityMemberships(userId)).map(m => m.tenant_id), [firmKey]);
    });

    await t.test("no invitation, no code and no session: pilot has no general signup and never emails a stranger", async () => {
      const open = await inviteFirstOwner(operator, "Stranger Check Ltd", "owner@stranger-check.example");
      const tenants = (await admin.query("SELECT count(*)::int AS n FROM control_plane.tenant")).rows[0].n;
      const challenges = async () => (await admin.query("SELECT count(*)::int AS n FROM identity.challenge WHERE email='stranger@example.com'")).rows[0].n;
      // Signup, an unknown sign-in, and an invitation request for someone else's (or no) invitation: answered the same
      // as a sent code, but nothing is stored or sent.
      for (const [purpose, invitationId] of [["signup"], ["signin"], ["invitation", open.invitationId], ["invitation", randomUUID()]]) {
        assert.equal(await pilot.request("stranger@example.com", purpose, invitationId), undefined, purpose);
      }
      assert.equal(await challenges(), 0);
      // The backstop: the identity login can't store one directly either.
      await assert.rejects(identityPool.query(`INSERT INTO identity.challenge(id,email,purpose,digest,requested_at,expires_at)
        VALUES (gen_random_uuid(),'stranger@example.com','signup',repeat('a',64),now(),now()+interval '1 minute')`), /V2_PILOT_CODE_NOT_ALLOWED/u);
      await assert.rejects(pilot.signIn("stranger@example.com", "signup"), { code: "INVALID_CODE" });
      await assert.rejects(pilot.signIn("stranger@example.com", "signin"), { code: "INVALID_CODE" });
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM control_plane.tenant")).rows[0].n, tenants);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM identity.user_email WHERE email='stranger@example.com'")).rows[0].n, 0);
    });

    await t.test("a repeat request is limited the same way for a known and an unknown address", async () => {
      // owner@smith.example is a known user (redeemed above); nobody@unknown.example is not. Each sequence starts past
      // every earlier window: a request, a repeat at once, nine more a minute apart (ten in all), then an eleventh
      // inside the ten minutes for another purpose.
      const sequence = async address => [
        await pilot.timed(address, "signin", 900_000),
        await pilot.timed(address, "signin", 0),
        ...await Array.from({ length: 9 }).reduce(async (done, _, i) => [...await done, await pilot.timed(address, "signin", 61_000)], []),
        await pilot.timed(address, "invitation", 50_000, randomUUID()),
      ];
      const known = await sequence("owner@smith.example"), unknown = await sequence("nobody@unknown.example");
      assert.deepEqual(known, ["sent", "RATE_LIMITED", ...Array(9).fill("sent"), "RATE_LIMITED"]);
      // The same answers; only the email itself differs (none is sent).
      assert.deepEqual(unknown.map(answer => answer === "accepted, nothing sent" ? "sent" : answer), known);
      assert.ok(unknown.every(answer => answer !== "sent"));
      // Only a keyed digest of the address is kept, never the address.
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM identity.v2_pilot_code_request WHERE email_digest=$1",
        [pilot.provider.digest("pilot-code-request:nobody@unknown.example")])).rows[0].n, 10);
    });

    await t.test("firm B's invitation never binds to firm A", async () => {
      const a = await inviteFirstOwner(operator, "Firm A Ltd", "owner@firm-a.example");
      const b = await inviteFirstOwner(operator, "Firm B Ltd", "owner@firm-b.example");
      // Firm A's owner address cannot redeem firm B's invitation.
      await assert.rejects(pilot.signIn("owner@firm-a.example", "invitation", b.invitationId), { code: "INVALID_CODE" });
      const session = await pilot.signIn("owner@firm-b.example", "invitation", b.invitationId);
      const { user_id: userId } = await userOf(session.sessionToken);
      assert.deepEqual((await identityMemberships(userId)).map(m => m.tenant_id), [b.firmKey]);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM app.membership WHERE tenant_id=$1", [a.firmKey])).rows[0].n, 0);
      const credential = randomBytes(32).toString("hex");
      await identityPool.query("SELECT identity.enter_linked_practice($1,$2,$3,$4)",
        [pilot.provider.digest(`session:${session.sessionToken}`), credential, enter, null]);
      assert.equal((await admin.query("SELECT identity_tenant_id FROM control_plane.identity_practice_credential WHERE token_digest=$1", [credential])).rows[0].identity_tenant_id, b.firmKey);
    });

    await t.test("2001's fictional practice firm is refused", async () => {
      await client.query("BEGIN");
      try {
        await client.query("INSERT INTO control_plane.tenant(id) VALUES ($1) ON CONFLICT DO NOTHING", [PRACTICE_TENANT]);
        await client.query("INSERT INTO control_plane.v2_pilot_firm(tenant_id,account_id,name_key) VALUES ($1,gen_random_uuid(),'v2 practice runtime')", [PRACTICE_TENANT]);
        await client.query("SET LOCAL ROLE jobguard_migration");
        await assert.rejects(client.query("SELECT * FROM app.v2_pilot_reinvite_first_owner($1,'owner@fiction.example')", [PRACTICE_TENANT]), /V2_PILOT_FICTIONAL_FIRM/u);
      } finally { await client.query("ROLLBACK"); }
    });

    await t.test("the delivery row is only ever a pilot_first_owner kind; audit and first-owner rows are append-only", async () => {
      const { invitationId } = await inviteFirstOwner(operator, "Kind Firm", "owner@kind.example");
      await assert.rejects(client.query("UPDATE control_plane.v2_pilot_owner_invite_delivery SET kind='quote_send' WHERE invitation_id=$1", [invitationId]),
        error => error.code === "23514");
      await assert.rejects(client.query("DELETE FROM control_plane.v2_pilot_audit"), /V2_PILOT_RECORD_IMMUTABLE/u);
      await assert.rejects(client.query("DELETE FROM control_plane.v2_pilot_first_owner"), /V2_PILOT_RECORD_IMMUTABLE/u);
      await assert.rejects(client.query("DELETE FROM control_plane.v2_pilot_invite_revocation"), /V2_PILOT_RECORD_IMMUTABLE/u);
    });

    await t.test("2274, 2275 and 2346 are safe to run again and change nothing", async () => {
      const catalog = async () => (await client.query(`SELECT p.oid::regprocedure::text AS fn, md5(p.prosrc) AS body, p.proacl::text AS acl, pg_get_userbyid(p.proowner) AS owner
        FROM pg_proc p WHERE p.oid IN ('identity.provision_verified_challenge(uuid)'::regprocedure, 'app.linked_practice_parent(text)'::regprocedure,
          'app.v2_pilot_invite_first_owner(text,text)'::regprocedure, 'app.v2_pilot_linked_practice_allowed(uuid,uuid)'::regprocedure,
          'app.v2_pilot_reinvite_first_owner(uuid,text)'::regprocedure, 'app.v2_pilot_revoke_first_owner_invite(uuid)'::regprocedure,
          'identity.v2_pilot_code_allowed(text,text,uuid)'::regprocedure) ORDER BY 1`)).rows;
      const constraints = async () => (await client.query(`SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE connamespace='identity'::regnamespace ORDER BY 1,2`)).rows;
      const before = [await catalog(), await constraints()];
      await client.query(await migration("2274_v2_pilot_identity"));
      await client.query(await migration("2275_v2_pilot_first_owner"));
      await client.query(await migration("2346_v2_pilot_linked_practice_contract"));
      assert.deepEqual([await catalog(), await constraints()], before);
      const body = (await client.query("SELECT prosrc FROM pg_proc WHERE oid='identity.provision_verified_challenge(uuid)'::regprocedure")).rows[0].prosrc;
      assert.equal(body.split("identity.v2_pilot_redeem_first_owner(c,i,u)").length, 2);
      assert.equal(body.split("IF c.purpose='signup' AND app.v2_is_pilot() THEN RETURN NULL; END IF;").length, 2);
    });
  } finally {
    operator?.release();
    if (client) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
    // pg-pool's end() resolves once its clients are removed, before their sockets have closed; the server stop that
    // follows can then terminate one ("administrator command"). That is teardown, not a test result.
    for (const pool of [identityPool, admin, control]) pool?.on("error", () => undefined);
    await Promise.all([identityPool?.end(), admin?.end(), control?.end()]);
    await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
