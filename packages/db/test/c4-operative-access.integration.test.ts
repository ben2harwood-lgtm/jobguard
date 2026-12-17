import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import { jobDoorsActor } from "./lp-job-doors-fixtures.js";
import { seedActiveContractorAgreement } from "./contractor-agreement-test-fixture.js";
import { startLp0Database, RUNTIME_TEST_PASSWORD } from "./lp-0-catalog.js";
import { closeTestPools } from "./pool-test-utils.js";
import { closeWorkerFixtureCluster } from "./worker-login-fixture.js";
import { appendAuditBatch } from "../src/audit.js";
import { verifiedTenantContextFromMembership, withTenant, type AuthenticatedMembership } from "../src/tenant-context.js";
import { IdentityRepository } from "../src/index.js";
import { PersistedAuthProvider } from "../../../apps/api/src/auth/persisted-auth-provider.js";

// C4 (Enterprise R1): operatives without company email sign in with an owner-issued one-time code.
let fixture: Awaited<ReturnType<typeof startLp0Database>>;
let db: { owner: Pool; runtime: Pool; identity: Pool };
beforeAll(async () => {
  fixture = await startLp0Database(62792);
  await fixture.bootstrapRuntimeLogin();
  await fixture.admin.query("ALTER ROLE jobguard_identity LOGIN PASSWORD 'identity-fixture'");
  const runtime = new Pool({host:"127.0.0.1",port:fixture.port,database:fixture.databaseName,user:"jobguard_runtime",password:RUNTIME_TEST_PASSWORD,max:2});
  const identity = new Pool({host:"127.0.0.1",port:fixture.port,database:fixture.databaseName,user:"jobguard_identity",password:"identity-fixture",max:6});
  db = {owner:fixture.admin,runtime,identity};
}, 300_000);
afterAll(async () => {
  try { await Promise.all([closeTestPools(db?.identity, db?.runtime), fixture && closeWorkerFixtureCluster(fixture.port)]); }
  finally { await fixture?.stop(); }
});

// A fresh HMAC key per run: the database stores only digests, so the test needs no fixed key.
const key = randomBytes(32).toString("hex");
const digestOf = (selector: string, secret: string) => createHmac("sha256", key).update(`operative-code.v1:${selector}:${secret}`).digest("hex");
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const part = (n: number) => Array.from(randomBytes(n), b => alphabet[b & 31]).join("");
const freshCode = () => { const selector = part(8), secret = part(12); return { id: randomUUID(), selector, secret, digest: digestOf(selector, secret) }; };

async function member(tenant?: string, role = "owner", account?: string) {
  const a = await jobDoorsActor(db.owner, tenant), digest = randomBytes(32).toString("hex"), sessionId = randomUUID();
  if (account) await db.owner.query("UPDATE app.membership SET account_id=$3 WHERE tenant_id=$1 AND id=$2", [a.tenant,a.member,account]);
  await db.owner.query("UPDATE app.membership SET role=$3 WHERE tenant_id=$1 AND id=$2", [a.tenant,a.member,role]);
  await db.owner.query("INSERT INTO identity.user_email(email,user_id) VALUES($1,$2)", [`${a.person}@fictional.invalid`,a.person]);
  await db.owner.query("INSERT INTO identity.membership_locator VALUES($1,$2,$3)", [a.person,a.tenant,a.member]);
  await db.owner.query("INSERT INTO identity.session(id,user_id,token_digest,csrf_token,environment,expires_at) VALUES($1,$2,$3,'fictional','synthetic_demo',clock_timestamp()+interval '1 hour')", [sessionId,a.person,digest]);
  if (role === "owner" && !tenant) { await assignContractorTrack({...a, digest}); await seedActiveContractorAgreement(db.owner, a.tenant); }
  return {...a,account:account ?? a.account,digest,sessionId};
}
type Member = Awaited<ReturnType<typeof member>>;
async function assignContractorTrack(a: {tenant:string;member:string;person:string;digest:string}) {
  const id = randomUUID(), actorRef = "operations:c4-fixture";
  const context = verifiedTenantContextFromMembership({ tenantId:a.tenant, membershipId:a.member, identityUserId:a.person } as AuthenticatedMembership, { kind:"real",credential:a.digest });
  await withTenant(db.owner, context, async tx => {
    await tx.$client.query("SET LOCAL ROLE jobguard_migration");
    await tx.$client.query("SELECT app.assign_commercial_track($1,$2,'contractor',$3,0,$4)", [a.tenant,id,`synthetic-agreement:${a.tenant}`,actorRef]);
    await appendAuditBatch(tx, [{id,version:"audit.v1",actorRef,eventType:"commercial_track.assigned",subjectType:"tenant",subjectRef:a.tenant,payload:{references:{assignment:id,environment:"synthetic_demo"}}}]);
  });
}
async function tx<T>(fn: (c: PoolClient) => Promise<T>, pool = db.identity): Promise<T> {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}
const add = (o: Member, name = "Kofi", code = freshCode()) => tx(async c => ({ code,
  result: (await c.query("SELECT identity.operative_add($1,$2,$3,$4,$5,$6,1) r", [o.digest,o.tenant,name,code.id,code.selector,code.digest])).rows[0].r }));
const issue = (o: Member, membership: string, code = freshCode()) => tx(async c => ({ code,
  result: (await c.query("SELECT identity.operative_issue_code($1,$2,$3,$4,$5,$6,1) r", [o.digest,o.tenant,membership,code.id,code.selector,code.digest])).rows[0].r }));
const ownerCall = (fn: string, o: Member, membership: string) => tx(async c =>
  (await c.query(`SELECT identity.${fn}($1,$2,$3) r`, [o.digest,o.tenant,membership])).rows[0].r);
const ip = () => randomBytes(32).toString("hex");
async function redeemIn(c: PoolClient, selector: string, secret: string, from = ip(), limit = 10, prior: string | null = null) {
  const begin = (await c.query("SELECT * FROM identity.operative_redeem_begin($1,$2,$3)", [selector,from,limit])).rows[0];
  if (begin.rate_limited) return { outcome: "rate_limited" as const };
  const candidate = digestOf(selector, secret);
  const session = randomUUID(), token = randomBytes(32).toString("hex");
  const finish = (await c.query("SELECT * FROM identity.operative_redeem_finish($1,$2,$3,$4,$5,$6,$7)", [begin.code_id,selector,candidate,session,token,"csrf-fictional-token-0000",prior])).rows[0];
  return { outcome: finish.outcome as string, session, token, membership: finish.membership_id as string | null };
}
const redeem = (selector: string, secret: string, from?: string, limit?: number, prior?: string | null) => tx(c => redeemIn(c, selector, secret, from, limit, prior ?? null));
const memberships = async (userSessionToken: string) => {
  const s = (await db.owner.query("SELECT id,user_id FROM identity.session WHERE token_digest=$1", [userSessionToken])).rows[0];
  return (await db.owner.query("SELECT * FROM identity.sso_session_memberships($1,$2)", [s.user_id,s.id])).rows;
};
const codeRow = async (id: string) => (await db.owner.query("SELECT * FROM identity.operative_access_code WHERE id=$1", [id])).rows[0];
const userOf = async (membership: string) => (await db.owner.query("SELECT user_id FROM identity.code_only_user WHERE membership_id=$1", [membership])).rows[0].user_id as string;

it("owner adds two email-less operatives; each code mints one session bound to its own membership", async () => {
  const o = await member();
  const k = await add(o, "Kofi"), j = await add(o, "Jo");
  expect(k.result).toMatchObject({ version: "operative-access-result.v1", codeId: k.code.id });
  const rk = await redeem(k.code.selector, k.code.secret), rj = await redeem(j.code.selector, j.code.secret);
  expect([rk.outcome, rj.outcome]).toEqual(["session", "session"]);
  const mk = await memberships(rk.token!), mj = await memberships(rj.token!);
  expect(mk.map(m => [m.id, m.role, m.email])).toEqual([[k.result.membershipId, "operative", null]]);
  expect(mj.map(m => m.id)).toEqual([j.result.membershipId]);
  const s = (await db.owner.query("SELECT os.source_code_id,os.membership_id,s.expires_at-clock_timestamp() <= interval '12 hours' short FROM identity.session s JOIN identity.operative_session os ON os.session_id=s.id WHERE s.token_digest=$1", [rk.token])).rows[0];
  expect(s).toMatchObject({ source_code_id: k.code.id, membership_id: k.result.membershipId, short: true });
  // Single use: the same code never mints a second session.
  expect((await redeem(k.code.selector, k.code.secret)).outcome).toBe("refused");
  const roster = await tx(async c => (await c.query("SELECT identity.operative_roster($1,$2) r", [o.digest,o.tenant])).rows[0].r);
  expect(roster.operatives.map((r: {displayName:string}) => r.displayName)).toEqual(["Jo", "Kofi"]);
  expect(JSON.stringify(roster)).not.toContain(k.code.selector);
});

it("only the owner of the same tenant and account may add, issue, cancel or sign out", async () => {
  const o = await member(), k = await add(o);
  const otherAccount = randomUUID();
  await db.owner.query("INSERT INTO app.account(tenant_id,id,name) VALUES($1,$2,'Fictional second account')", [o.tenant,otherAccount]);
  const refusers = [...await Promise.all(["admin","estimator","foreman","finance","read_only"].map(r => member(o.tenant, r))),
    await member(o.tenant, "owner", otherAccount), await member()];
  // The operative role itself: a code-only operative's own session.
  const j = await add(o, "Jo"), rj = await redeem(j.code.selector, j.code.secret);
  refusers.push({ ...o, digest: rj.token! });
  // Owners of another account or tenant may add operatives to their own account, never act on Kofi.
  const owners = refusers.slice(5, 7);
  for (const r of refusers) {
    if (!owners.includes(r)) await expect(add(r)).rejects.toMatchObject({ code: "42501" });
    await expect(issue(r, k.result.membershipId)).rejects.toMatchObject({ code: "42501" });
    for (const fn of ["operative_cancel_code","operative_sign_out_everywhere"])
      await expect(ownerCall(fn, r, k.result.membershipId)).rejects.toMatchObject({ code: "42501" });
  }
  expect((await codeRow(k.code.id)).revoked_at).toBeNull();
  await expect(tx(c => c.query("SELECT identity.operative_add($1,$2,'x',$3,$4,$5,1)", [o.digest,o.tenant,randomUUID(),"AAAAAAAA",digestOf("AAAAAAAA","x")]), db.runtime)).rejects.toMatchObject({ code: "42501" });
});

it("enforces code-only invariants in the database", async () => {
  const o = await member(), k = await add(o), user = await userOf(k.result.membershipId);
  await expect(db.owner.query("INSERT INTO identity.user_email(email,user_id) VALUES($1,$2)", [`${user}@fictional.invalid`,user])).rejects.toMatchObject({ message: "OPERATIVE_CODE_ONLY" });
  await expect(db.owner.query("UPDATE app.membership SET role='admin' WHERE tenant_id=$1 AND id=$2", [o.tenant,k.result.membershipId])).rejects.toMatchObject({ message: "MEMBER_ADMIN_REFUSED" });
  await expect(tx(c => c.query("SELECT identity.member_change_role($1,$2,$3,'foreman')", [o.digest,o.tenant,k.result.membershipId]))).rejects.toMatchObject({ code: "42501" });
  const other = await jobDoorsActor(db.owner);
  await expect(db.owner.query("INSERT INTO app.membership(tenant_id,id,account_id,identity_user_id,role) VALUES($1,$2,$3,$4,'operative')", [other.tenant,randomUUID(),other.account,user])).rejects.toMatchObject({ message: "OPERATIVE_CODE_ONLY" });
  expect((await db.owner.query("SELECT count(*)::int n FROM pg_constraint WHERE conrelid='identity.code_only_user'::regclass AND contype='u'")).rows[0].n).toBe(2);
});

it("refuses expired, cancelled, superseded and exhausted codes with one answer, and the count commits", async () => {
  const o = await member(), k = await add(o);
  const second = await issue(o, k.result.membershipId);
  expect((await codeRow(k.code.id)).revoke_reason).toBe("superseded");
  expect((await redeem(k.code.selector, k.code.secret)).outcome).toBe("refused");
  for (let i = 0; i < 5; i++) expect((await redeem(second.code.selector, "WRONGWRONGWR")).outcome).toBe("refused");
  expect((await codeRow(second.code.id)).attempts).toBe(5);
  expect((await redeem(second.code.selector, second.code.secret)).outcome).toBe("refused");
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.security_event WHERE event_type='operative_code.exhausted' AND subject_id=$1", [second.code.id])).rows[0].n).toBe(1);
  const third = await issue(o, k.result.membershipId);
  await ownerCall("operative_cancel_code", o, k.result.membershipId);
  expect((await redeem(third.code.selector, third.code.secret)).outcome).toBe("refused");
  const fourth = await issue(o, k.result.membershipId);
  await db.owner.query("UPDATE identity.operative_access_code SET issued_at=issued_at-interval '31 minutes',expires_at=expires_at-interval '31 minutes' WHERE id=$1", [fourth.code.id]);
  expect((await redeem(fourth.code.selector, fourth.code.secret)).outcome).toBe("refused");
  expect((await redeem("ZZZZZZZZ", "WRONGWRONGWR")).outcome).toBe("refused");
  // Reissue throttle: five codes per operative per hour (add + four issues so far).
  await issue(o, k.result.membershipId);
  await expect(issue(o, k.result.membershipId)).rejects.toMatchObject({ message: "OPERATIVE_REISSUE_LIMIT" });
});

it("charges unknown selectors to the per-IP window, which is separate from email sign-in", async () => {
  const from = ip();
  for (let i = 0; i < 3; i++) expect((await redeem(part(8), "WRONGWRONGWR", from, 3)).outcome).toBe("refused");
  expect((await redeem(part(8), "WRONGWRONGWR", from, 3)).outcome).toBe("rate_limited");
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.request_window")).rows[0].n).toBe(0);
});

it("finish cannot run without begin in the same transaction, a forged setting, or the selector", async () => {
  const o = await member(), k = await add(o);
  const finish = (c: PoolClient, selector: string | null) => c.query("SELECT * FROM identity.operative_redeem_finish($1,$2,$3,$4,$5,'csrf-fictional-token-0000',NULL)",
    [k.code.id,selector,k.code.digest,randomUUID(),randomBytes(32).toString("hex")]);
  await expect(tx(c => finish(c, k.code.selector))).rejects.toMatchObject({ message: "OPERATIVE_REDEEM_REFUSED" });
  // The old step-1 marker was a custom setting any role could set; it is no longer trusted.
  await expect(tx(async c => { await c.query("SELECT set_config('identity.operative_redeem',$1,true)", [k.code.id]); return finish(c, k.code.selector); }))
    .rejects.toMatchObject({ message: "OPERATIVE_REDEEM_REFUSED" });
  // Begin for another code in this transaction does not authorise this one; nor does a wrong or missing selector.
  const other = await add(o);
  await expect(tx(async c => { await c.query("SELECT * FROM identity.operative_redeem_begin($1,$2,10)", [other.code.selector, ip()]); return finish(c, k.code.selector); }))
    .rejects.toMatchObject({ message: "OPERATIVE_REDEEM_REFUSED" });
  await expect(tx(async c => { await c.query("SELECT * FROM identity.operative_redeem_begin($1,$2,10)", [k.code.selector, ip()]); return finish(c, other.code.selector); }))
    .rejects.toMatchObject({ message: "OPERATIVE_REDEEM_REFUSED" });
  await expect(tx(async c => { await c.query("SELECT * FROM identity.operative_redeem_begin($1,$2,10)", [k.code.selector, ip()]); return finish(c, null); }))
    .rejects.toMatchObject({ message: "OPERATIVE_REDEEM_REFUSED" });
  // A valid selector with a candidate that is not derived from the secret is a counted wrong guess.
  const wrong = await tx(async c => {
    await c.query("SELECT * FROM identity.operative_redeem_begin($1,$2,10)", [k.code.selector, ip()]);
    return (await c.query("SELECT * FROM identity.operative_redeem_finish($1,$2,$3,$4,$5,'csrf-fictional-token-0000',NULL)",
      [k.code.id,k.code.selector,"0".repeat(64),randomUUID(),randomBytes(32).toString("hex")])).rows[0];
  });
  expect(wrong.outcome).toBe("refused");
  expect((await db.owner.query("SELECT attempts FROM identity.operative_access_code WHERE id=$1", [k.code.id])).rows[0].attempts).toBe(1);
  const used = await db.owner.query("SELECT consumed_at FROM identity.operative_access_code WHERE id=$1", [k.code.id]);
  expect(used.rows[0].consumed_at).toBeNull();
});

it("charges refusals to the address window but not successful redeems", async () => {
  const o = await member(), from = ip();
  for (let i = 0; i < 4; i++) {
    const k = await add(o);
    expect((await redeem(k.code.selector, k.code.secret, from, 2)).outcome).toBe("session");
  }
  expect((await redeem(part(8), "WRONGWRONGWR", from, 2)).outcome).toBe("refused");
  expect((await redeem(part(8), "WRONGWRONGWR", from, 2)).outcome).toBe("refused");
  expect((await redeem(part(8), "WRONGWRONGWR", from, 2)).outcome).toBe("rate_limited");
});

it("removal, contractor revocation and sign-out-everywhere kill code sessions and open codes", async () => {
  const o = await member();
  const a = await add(o, "A"), b = await add(o, "B"), c = await add(o, "C");
  const ra = await redeem(a.code.selector, a.code.secret), rb = await redeem(b.code.selector, b.code.secret);
  const nextA = await issue(o, a.result.membershipId);
  await ownerCall("operative_sign_out_everywhere", o, a.result.membershipId);
  expect((await db.owner.query("SELECT revoked_at IS NOT NULL r FROM identity.session WHERE token_digest=$1", [ra.token])).rows[0].r).toBe(true);
  expect((await codeRow(nextA.code.id)).revoke_reason).toBe("signed_out");
  await tx(cl => cl.query("SELECT identity.member_remove($1,$2,$3)", [o.digest,o.tenant,b.result.membershipId]));
  expect((await db.owner.query("SELECT revoked_at IS NOT NULL r FROM identity.session WHERE token_digest=$1", [rb.token])).rows[0].r).toBe(true);
  await db.owner.query("INSERT INTO app.contractor_membership_revocation(tenant_id,id,membership_id) VALUES($1,$2,$3)", [o.tenant,randomUUID(),c.result.membershipId]);
  expect((await codeRow(c.code.id)).revoke_reason).toBe("member_removed");
  expect((await redeem(c.code.selector, c.code.secret)).outcome).toBe("refused");
});

it("turning on SSO-required or SCIM kills open codes and code sessions and blocks new ones", async () => {
  const o = await member(), a = await add(o, "A"), b = await add(o, "B");
  const ra = await redeem(a.code.selector, a.code.secret);
  // Fire the trigger function an SSO-required insert fires, on a synthetic one-connection table
  // (a real SSO connection needs the full SSO fixture; the trigger body is identical).
  const c = await db.owner.connect();
  try {
    await c.query("CREATE TEMP TABLE sso_fixture(tenant_id uuid)");
    await c.query("CREATE TRIGGER sso_fixture_t AFTER INSERT ON sso_fixture FOR EACH ROW EXECUTE FUNCTION identity.operative_codes_on_sso()");
    await c.query("INSERT INTO sso_fixture VALUES($1)", [o.tenant]);
    await c.query("DROP TABLE sso_fixture");
  } finally { c.release(); }
  expect(await memberships(ra.token!)).toEqual([]);
  expect((await db.owner.query("SELECT revoked_at IS NOT NULL r FROM identity.session WHERE token_digest=$1", [ra.token])).rows[0].r).toBe(true);
  expect((await codeRow(b.code.id)).revoke_reason).toBe("sso_enabled");
  await expect(add(o)).rejects.toMatchObject({ message: "OPERATIVE_SSO_REQUIRED" });
  await expect(issue(o, b.result.membershipId)).rejects.toMatchObject({ message: "OPERATIVE_SSO_REQUIRED" });
  // Removing access still works under SSO.
  await ownerCall("operative_sign_out_everywhere", o, b.result.membershipId);
  const roster = await tx(async c => (await c.query("SELECT identity.operative_roster($1,$2) r", [o.digest,o.tenant])).rows[0].r);
  expect(roster.codesBlocked).toBe(true);
});

it("a code session binds as its own membership only (LP-6), and never in another tenant", async () => {
  const o = await member(), other = await member(), k = await add(o), r = await redeem(k.code.selector, k.code.secret);
  const c = await db.runtime.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT app.bind_request('real',$1,$2)", [r.token,o.tenant]);
    expect((await c.query("SELECT app.current_actor() a")).rows[0].a).toBe(k.result.membershipId);
    await c.query("COMMIT");
  } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
  await expect(db.runtime.query("SELECT app.bind_request('real',$1,$2)", [r.token,other.tenant])).rejects.toMatchObject({ code: "42501" });
});

async function both<T>(first: (c: PoolClient) => Promise<unknown>, second: (c: PoolClient) => Promise<T>) {
  // first runs and holds its locks; second starts and must wait on the tenant key; first commits.
  const c1 = await db.identity.connect(), c2 = await db.identity.connect();
  try {
    await c1.query("BEGIN"); await first(c1);
    await c2.query("BEGIN");
    const pending = second(c2).then(async v => { await c2.query("COMMIT"); return v; }, async e => { await c2.query("ROLLBACK"); throw e; });
    for (let i = 0; ; i++) {
      const n = (await db.owner.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rows[0].n;
      if (n >= 1) break;
      if (i > 200) throw new Error("second transaction never waited on the tenant key");
      await new Promise(res => setTimeout(res, 10));
    }
    await c1.query("COMMIT");
    return await pending;
  } finally { c1.release(); c2.release(); }
}
const removeIn = (o: Member, membership: string) => (c: PoolClient) => c.query("SELECT identity.member_remove($1,$2,$3)", [o.digest,o.tenant,membership]);
const live = async (membership: string) => (await db.owner.query("SELECT count(*)::int n FROM identity.session s JOIN identity.code_only_user u ON u.user_id=s.user_id WHERE u.membership_id=$1 AND s.revoked_at IS NULL", [membership])).rows[0].n;

it("redeem vs removal is serialised in both commit orders and ends with no live session", async () => {
  const o = await member();
  const a = await add(o, "A");
  // Order 1: redeem holds the tenant key, removal waits, then kills the new session.
  await both(c => redeemIn(c, a.code.selector, a.code.secret), removeIn(o, a.result.membershipId));
  expect(await live(a.result.membershipId)).toBe(0);
  expect((await codeRow(a.code.id)).consumed_at).not.toBeNull();
  // Order 2: removal holds the key, redeem waits and is refused.
  const b = await add(o, "B");
  const r = await both(removeIn(o, b.result.membershipId), c => redeemIn(c, b.code.selector, b.code.secret));
  expect(r.outcome).toBe("refused");
  expect(await live(b.result.membershipId)).toBe(0);
  expect((await codeRow(b.code.id)).revoke_reason).toBe("member_removed");
});

it("redeem vs cancel and two redeems of one code: exactly one outcome wins", async () => {
  const o = await member(), a = await add(o, "A");
  const cancel = (c: PoolClient) => c.query("SELECT identity.operative_cancel_code($1,$2,$3)", [o.digest,o.tenant,a.result.membershipId]);
  const r = await both(cancel, c => redeemIn(c, a.code.selector, a.code.secret));
  expect(r.outcome).toBe("refused");
  expect(await live(a.result.membershipId)).toBe(0);
  const b = await add(o, "B");
  await both(c => redeemIn(c, b.code.selector, b.code.secret), c => c.query("SELECT identity.operative_cancel_code($1,$2,$3)", [o.digest,o.tenant,b.result.membershipId]));
  expect(await live(b.result.membershipId)).toBe(1);
  expect((await codeRow(b.code.id)).consumed_at).not.toBeNull();
  const d = await add(o, "D");
  const second = await both(c => redeemIn(c, d.code.selector, d.code.secret), c => redeemIn(c, d.code.selector, d.code.secret));
  expect(second.outcome).toBe("refused");
  expect(await live(d.result.membershipId)).toBe(1);
});

it("concurrent wrong guesses on separate connections all count and lock the code", async () => {
  const o = await member(), a = await add(o);
  const results = await Promise.all(Array.from({ length: 7 }, () => redeem(a.code.selector, "WRONGWRONGWR")));
  expect(results.every(r => r.outcome === "refused")).toBe(true);
  expect((await codeRow(a.code.id)).attempts).toBe(5);
  expect((await redeem(a.code.selector, a.code.secret)).outcome).toBe("refused");
});

it("emergency invalidation revokes every open code and code session", async () => {
  const o = await member(), a = await add(o, "A"), b = await add(o, "B");
  const ra = await redeem(a.code.selector, a.code.secret);
  await db.owner.query("SELECT identity.operative_codes_invalidate_all()");
  expect((await db.owner.query("SELECT revoked_at IS NOT NULL r FROM identity.session WHERE token_digest=$1", [ra.token])).rows[0].r).toBe(true);
  expect((await codeRow(b.code.id)).revoke_reason).toBe("emergency");
  await expect(db.identity.query("SELECT identity.operative_codes_invalidate_all()")).rejects.toMatchObject({ code: "42501" });
});

it("a code-only user cannot get a session except by redeeming (no unmarked identity.session rows)", async () => {
  const o = await member(), k = await add(o);
  const person = (await db.owner.query("SELECT user_id FROM identity.code_only_user WHERE membership_id=$1", [k.result.membershipId])).rows[0].user_id;
  await expect(tx(c => c.query("INSERT INTO identity.session(id,user_id,token_digest,csrf_token,environment,expires_at) VALUES($1,$2,$3,'fictional-csrf-token-000000','synthetic_demo',clock_timestamp()+interval '1 hour')",
    [randomUUID(),person,randomBytes(32).toString("hex")]))).rejects.toMatchObject({ message: "OPERATIVE_CODE_ONLY" });
  // Ordinary users are unaffected, and a redeemed session commits.
  expect((await redeem(k.code.selector, k.code.secret)).outcome).toBe("session");
});

it("adding an operative creates the contractor member row, so team status and revocation work on the returned id", async () => {
  const o = await member(), k = await add(o);
  const row = (await db.owner.query("SELECT email,client_id FROM app.contractor_member WHERE tenant_id=$1 AND membership_id=$2", [o.tenant,k.result.membershipId])).rows[0];
  expect(row).toEqual({ email: `operative-${k.result.membershipId}@code-only.invalid`, client_id: null });
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.user_email e JOIN identity.code_only_user c ON c.user_id=e.user_id WHERE c.membership_id=$1", [k.result.membershipId])).rows[0].n).toBe(0);
  const active = await db.owner.connect();
  try {
    await active.query("BEGIN");
    await active.query("SELECT set_config('app.tenant_id',$1,true)", [o.tenant]);
    expect((await active.query("SELECT app.contractor_member_active($1) a", [k.result.membershipId])).rows[0].a).toBe(true);
    await active.query("COMMIT");
  } finally { await active.query("ROLLBACK").catch(() => undefined); active.release(); }
  await db.owner.query("INSERT INTO app.contractor_membership_revocation(tenant_id,id,membership_id) VALUES($1,$2,$3)", [o.tenant,randomUUID(),k.result.membershipId]);
  expect((await codeRow(k.code.id)).revoke_reason).toBe("member_removed");
});

it("the SSO/SCIM block backfill sees every tenant when run as the deployed migration role", async () => {
  const sso = await member(), scim = await member(), plain = await member();
  for (const t of [sso.tenant, scim.tenant]) {
    const connection = randomUUID();
    await db.owner.query("INSERT INTO identity.sso_connection(tenant_id,id,metadata) VALUES($1,$2,$3)",
      [t,connection,{version:"sso-metadata.v1",protocol:"saml2",provider:"in-process-test-idp",id:connection,tenantId:t}]);
    if (t === sso.tenant) await db.owner.query("INSERT INTO identity.sso_required_event(tenant_id,id,revision,required,connection_id,actor_membership_id,actor_kind,reason) VALUES($1,$2,1,true,$3,$4,'admin','Fictional tenant now requires SSO sign-in')",
      [t,randomUUID(),connection,sso.member]);
    else await db.owner.query("INSERT INTO identity.scim2_binding(tenant_id,id,connection_id,enabled,token_hash,expires_at) VALUES($1,$2,$3,true,$4,clock_timestamp()+interval '1 day')",
      [t,randomUUID(),connection,randomBytes(32).toString("hex")]);
  }
  const migration = (await import("node:fs/promises")).readFile(new URL("../migrations/0797_operative_access_codes.sql", import.meta.url), "utf8");
  const sql = await migration, backfill = sql.slice(sql.indexOf("-- C4_BACKFILL_BEGIN"), sql.indexOf("-- C4_BACKFILL_END"));
  const c = await db.owner.connect();
  try {
    await c.query("BEGIN");
    await c.query("DELETE FROM identity.operative_code_block WHERE tenant_id = ANY($1)", [[sso.tenant, scim.tenant, plain.tenant]]);
    await c.query("SET LOCAL ROLE jobguard_migration");
    await c.query(backfill);
    await c.query("RESET ROLE");
    const blocked = (await c.query("SELECT tenant_id,reason FROM identity.operative_code_block WHERE tenant_id = ANY($1) ORDER BY reason", [[sso.tenant, scim.tenant, plain.tenant]])).rows;
    expect(blocked).toEqual([{ tenant_id: scim.tenant, reason: "scim" }, { tenant_id: sso.tenant, reason: "sso" }]);
    // The backfill-only policies are gone afterwards.
    expect((await c.query("SELECT count(*)::int n FROM pg_policies WHERE policyname='c4_operative_block_backfill'")).rows[0].n).toBe(0);
  } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
});

it("a code-only operative cannot be given any contractor grant except operative", async () => {
  const o = await member(), k = await add(o);
  const grant = (role: string) => db.owner.query("INSERT INTO app.role_grant(tenant_id,id,membership_id,role,scope_kind,scope_id) VALUES($1,$2,$3,$4,'tenant',$1)",
    [o.tenant,randomUUID(),k.result.membershipId,role]);
  for (const role of ["admin", "finance", "supervisor", "owner"]) await expect(grant(role)).rejects.toMatchObject({ message: "MEMBER_ADMIN_REFUSED" });
  // An operative grant is not refused by the C4 guard: it reaches the existing contractor grant
  // guards (feature and actor checks, which this unbound fixture does not satisfy).
  const operative = await grant("operative").then(() => "inserted", (e: Error) => e.message);
  expect(operative).not.toBe("MEMBER_ADMIN_REFUSED");
});

it("spent redeem window rows expire for every address, not just the one redeeming", async () => {
  const stale = ip(), now = ip();
  await db.owner.query("INSERT INTO identity.operative_redeem_window(ip_digest,requested_at,transaction_id) VALUES($1,clock_timestamp()-interval '2 days',pg_current_xact_id())", [stale]);
  expect((await redeem(part(8), "WRONGWRONGWR", now, 3)).outcome).toBe("refused");
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.operative_redeem_window WHERE ip_digest=$1", [stale])).rows[0].n).toBe(0);
  // Current limits still hold for the active address.
  for (let i = 0; i < 2; i++) await redeem(part(8), "WRONGWRONGWR", now, 3);
  expect((await redeem(part(8), "WRONGWRONGWR", now, 3)).outcome).toBe("rate_limited");
});

// ---- C4b (0798): the redeem transaction also mints a linked contractor practice session ----
async function redeemLinked(selector: string, secret: string, prior: string | null = null) {
  return tx(async c => {
    const r = await redeemIn(c, selector, secret, ip(), 10, prior);
    if (r.outcome !== "session") return { ...r, site: null as string | null };
    const site = randomUUID();
    await c.query("SELECT identity.operative_site_session($1,$2)", [r.session, site]);
    return { ...r, site };
  });
}
/** The contractor practice session as the site routes resolve it (one live row or none). */
const sitePractice = async (site: string) => (await db.owner.query("SELECT * FROM app.contractor_practice_session_live($1)", [site])).rows;

it("C4b: redeem links one practice session to the operative's own membership with the identity session's expiry", async () => {
  const o = await member(), k = await add(o, "Kofi");
  const r = await redeemLinked(k.code.selector, k.code.secret);
  expect(r.outcome).toBe("session");
  expect((await sitePractice(r.site!)).map(x => [x.tenant_id, x.membership_id, x.identity_user_id])).toEqual([[o.tenant, k.result.membershipId, await userOf(k.result.membershipId)]]);
  const expiries = (await db.owner.query(`SELECT s.expires_at=p.expires_at same FROM identity.operative_site_session l
    JOIN identity.session s ON s.id=l.identity_session_id JOIN control_plane.contractor_practice_session p ON p.session_digest=l.practice_session_digest
    WHERE l.identity_session_id=$1`, [r.session])).rows;
  expect(expiries).toEqual([{ same: true }]);
  // The contractor site routes' own resolver (startLp0Database runs in synthetic_demo).
  const { contractorSessionContext } = await import("../src/contractor-session-context.js");
  expect((await contractorSessionContext(db.runtime, r.site!)).tenantId).toBe(o.tenant);
});

it("C4b: every way the identity session ends also ends the practice session", async () => {
  const o = await member();
  const a = await add(o, "A"), b = await add(o, "B"), c = await add(o, "C"), d = await add(o, "D");
  const [ra, rb, rc, rd] = [await redeemLinked(a.code.selector, a.code.secret), await redeemLinked(b.code.selector, b.code.secret),
    await redeemLinked(c.code.selector, c.code.secret), await redeemLinked(d.code.selector, d.code.secret)];
  for (const r of [ra, rb, rc, rd]) expect(await sitePractice(r.site!)).toHaveLength(1);
  await ownerCall("operative_sign_out_everywhere", o, a.result.membershipId);
  expect(await sitePractice(ra.site!)).toEqual([]);
  // Phone sign-out: the identity provider's own statement, as jobguard_identity.
  await db.identity.query("UPDATE identity.session SET revoked_at=clock_timestamp() WHERE token_digest=$1 AND revoked_at IS NULL", [rb.token]);
  expect(await sitePractice(rb.site!)).toEqual([]);
  await tx(cl => cl.query("SELECT identity.member_remove($1,$2,$3)", [o.digest,o.tenant,c.result.membershipId]));
  expect(await sitePractice(rc.site!)).toEqual([]);
  await db.owner.query("SELECT identity.operative_codes_invalidate_all()");
  expect(await sitePractice(rd.site!)).toEqual([]);
  // Each revocation carries its audit event in the tenant chain (required at commit by 0765).
  const audited = (await db.owner.query(`SELECT count(*)::int n FROM app.audit_event e JOIN control_plane.contractor_practice_session p
    ON e.subject_ref=p.session_id::text AND e.tenant_id=p.tenant_id WHERE e.event_type='contractor.practice_session.revoked' AND p.session_digest=ANY(
    SELECT l.practice_session_digest FROM identity.operative_site_session l WHERE l.identity_session_id=ANY($1::uuid[]))`, [[ra.session, rb.session, rc.session, rd.session]])).rows[0].n;
  expect(audited).toBe(4);
});

it("C4b: one sign-out that ends two linked phones revokes both at commit, each audited, and leaves no revocation scope rows", async () => {
  const o = await member(), a = await add(o, "A");
  const first = await redeemLinked(a.code.selector, a.code.secret);
  const second = await issue(o, a.result.membershipId), other = await redeemLinked(second.code.selector, second.code.secret);
  expect([await sitePractice(first.site!), await sitePractice(other.site!)].map(r => r.length)).toEqual([1, 1]);
  // One statement revokes both identity sessions; the revocation runs at commit (deferred constraint trigger).
  expect((await db.owner.query("SELECT tgdeferrable,tginitdeferred FROM pg_trigger WHERE tgname='operative_site_session_end'")).rows).toEqual([{ tgdeferrable: true, tginitdeferred: true }]);
  await tx(cl => cl.query("UPDATE identity.session SET revoked_at=clock_timestamp() WHERE id=ANY($1::uuid[]) AND revoked_at IS NULL", [[first.session, other.session]]));
  expect([await sitePractice(first.site!), await sitePractice(other.site!)]).toEqual([[], []]);
  const audited = (await db.owner.query(`SELECT count(*)::int n FROM app.audit_event e JOIN control_plane.contractor_practice_session p
    ON e.subject_ref=p.session_id::text AND e.tenant_id=p.tenant_id JOIN identity.operative_site_session l ON p.session_digest=l.practice_session_digest
    WHERE e.event_type='contractor.practice_session.revoked' AND l.identity_session_id=ANY($1::uuid[])`, [[first.session, other.session]])).rows[0].n;
  expect(audited).toBe(2);
  expect((await db.owner.query("SELECT count(*)::int n FROM control_plane.lp11_practice_revoke_audit")).rows[0].n).toBe(0);
});

it("C4b: a replacing redeem on a shared phone ends the prior operative's practice session; the new one is live", async () => {
  const o = await member(), a = await add(o, "A"), b = await add(o, "B");
  const ra = await redeemLinked(a.code.selector, a.code.secret);
  const rb = await redeemLinked(b.code.selector, b.code.secret, ra.token!);
  expect(rb.outcome).toBe("session");
  expect(await sitePractice(ra.site!)).toEqual([]);
  expect((await sitePractice(rb.site!)).map(x => x.membership_id)).toEqual([b.result.membershipId]);
});

it("C4b: the link refuses outside the redeem transaction, twice, for a non-code session, and for other roles", async () => {
  const o = await member(), a = await add(o, "A");
  const plain = await redeem(a.code.selector, a.code.secret);
  // A code session redeemed in an earlier transaction cannot be linked later.
  await expect(tx(c => c.query("SELECT identity.operative_site_session($1,$2)", [plain.session, randomUUID()]))).rejects.toMatchObject({ code: "42501" });
  // A no-op update by the identity role gives that older session a current xmin, but its code was not consumed here.
  await expect(tx(async c => {
    expect((await c.query("UPDATE identity.session SET revoked_at=revoked_at WHERE id=$1", [plain.session])).rowCount).toBe(1);
    await c.query("SELECT identity.operative_site_session($1,$2)", [plain.session, randomUUID()]);
  })).rejects.toMatchObject({ code: "42501" });
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.operative_site_session WHERE identity_session_id=$1", [plain.session])).rows[0].n).toBe(0);
  // An ordinary (email) identity session is not a code session.
  await expect(tx(c => c.query("SELECT identity.operative_site_session($1,$2)", [o.sessionId, randomUUID()]))).rejects.toMatchObject({ code: "42501" });
  const again = await issue(o, a.result.membershipId);
  await expect(tx(async c => {
    const r = await redeemIn(c, again.code.selector, again.code.secret);
    await c.query("SELECT identity.operative_site_session($1,$2)", [r.session, randomUUID()]);
    await c.query("SELECT identity.operative_site_session($1,$2)", [r.session, randomUUID()]);
  })).rejects.toMatchObject({ code: "42501" });
  const grants = (await db.owner.query(`SELECT r.rolname, has_function_privilege(r.oid,'identity.operative_site_session(uuid,uuid)','EXECUTE') can
    FROM pg_roles r WHERE r.rolname IN ('jobguard_identity','jobguard_runtime','jobguard_worker','jobguard_infrastructure') ORDER BY 1`)).rows;
  expect(grants).toEqual([{ rolname: "jobguard_identity", can: true }, { rolname: "jobguard_infrastructure", can: false },
    { rolname: "jobguard_runtime", can: false }, { rolname: "jobguard_worker", can: false }]);
  expect((await db.owner.query("SELECT has_function_privilege('public','identity.operative_site_session(uuid,uuid)','EXECUTE') can")).rows[0].can).toBe(false);
  await expect(db.runtime.query("SELECT * FROM identity.operative_site_session")).rejects.toMatchObject({ code: "42501" });
});

async function endOperativeEntitlement(tenant: string) {
  const c = await db.owner.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,54))", [tenant]);
    await c.query("INSERT INTO app.contractor_agreement_status_revision(tenant_id,id,assignment_id,revision,status,schema_version,environment,fictional_source) SELECT tenant_id,$2,assignment_id,revision+1,'inactive',schema_version,environment,$3 FROM app.contractor_agreement_status_revision WHERE tenant_id=$1 ORDER BY revision DESC LIMIT 1", [tenant, randomUUID(), `fictional-fixture:${randomUUID()}`]);
    await c.query("COMMIT");
  } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}

it("0802: a code is reissued only while the company's operative entitlement is live", async () => {
  const o = await member(), k = await add(o, "Kofi");
  const live = await issue(o, k.result.membershipId);
  expect(live.result).toMatchObject({ version: "operative-access-result.v1", membershipId: k.result.membershipId });
  await endOperativeEntitlement(o.tenant);
  const before = (await db.owner.query("SELECT count(*)::int n FROM identity.operative_access_code WHERE membership_id=$1", [k.result.membershipId])).rows[0].n;
  await expect(issue(o, k.result.membershipId)).rejects.toMatchObject({ code: "42501" });
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.operative_access_code WHERE membership_id=$1", [k.result.membershipId])).rows[0].n).toBe(before);
  // The code issued while live still redeems (ending the entitlement stops new codes; access removal is C2's job).
  expect((await redeem(live.code.selector, live.code.secret)).outcome).toBe("session");
});

it("0802: redeem begin refuses a NULL per-address limit instead of skipping it", async () => {
  const o = await member(), k = await add(o, "Kofi"), from = ip();
  await expect(tx(c => c.query("SELECT * FROM identity.operative_redeem_begin($1,$2,NULL)", [k.code.selector, from])))
    .rejects.toMatchObject({ message: expect.stringContaining("OPERATIVE_REDEEM_REFUSED") });
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.operative_redeem_window WHERE ip_digest=$1", [from])).rows[0].n).toBe(0);
  expect((await redeem(k.code.selector, k.code.secret, from)).outcome).toBe("session");
});

it("0802: revoking an identity session with no linked practice session commits and touches no practice row", async () => {
  const o = await member();
  const before = (await db.owner.query("SELECT count(*)::int n FROM control_plane.contractor_practice_session WHERE revoked_at IS NOT NULL")).rows[0].n;
  await tx(c => c.query("UPDATE identity.session SET revoked_at=clock_timestamp() WHERE id=$1", [o.sessionId]), db.owner);
  expect((await db.owner.query("SELECT revoked_at IS NOT NULL r FROM identity.session WHERE id=$1", [o.sessionId])).rows[0].r).toBe(true);
  expect((await db.owner.query("SELECT count(*)::int n FROM control_plane.contractor_practice_session WHERE revoked_at IS NOT NULL")).rows[0].n).toBe(before);
});

it("C4b lock order (0806): sign-out-everywhere locks the linked practice session before it seals its audit, not at commit", async () => {
  const o = await member(), a = await add(o, "A");
  const r = await redeemLinked(a.code.selector, a.code.secret);
  const practice = (await db.owner.query("SELECT p.session_id FROM identity.operative_site_session l JOIN control_plane.contractor_practice_session p ON p.session_digest=l.practice_session_digest WHERE l.identity_session_id=$1", [r.session])).rows[0].session_id as string;
  const c1 = await db.identity.connect();
  try {
    await c1.query("BEGIN");
    // The owner's call has returned, so its audit seal (and the audit head lock) is done; COMMIT has not run.
    await c1.query("SELECT identity.operative_sign_out_everywhere($1,$2,$3)", [o.digest, o.tenant, a.result.membershipId]);
    // A contractor practice revoke takes this row first, then the audit head. Holding the row already means
    // the deferred revocation at commit never takes a practice lock after the audit head (no deadlock).
    const probe = await db.owner.connect();
    try {
      await probe.query("BEGIN");
      await expect(probe.query("SELECT 1 FROM control_plane.contractor_practice_session WHERE session_id=$1 FOR UPDATE NOWAIT", [practice])).rejects.toMatchObject({ code: "55P03" });
    } finally { await probe.query("ROLLBACK").catch(() => undefined); probe.release(); }
    await c1.query("COMMIT");
  } catch (e) { await c1.query("ROLLBACK").catch(() => undefined); throw e; } finally { c1.release(); }
  expect(await sitePractice(r.site!)).toEqual([]);
});
/** Runs `step` in an open transaction, then shows from a second connection that the linked practice row is already locked, before COMMIT. */
async function practiceHeldBeforeCommit(identitySession: string, step: (c: PoolClient) => Promise<unknown>, pool = db.identity) {
  const practice = (await db.owner.query("SELECT p.session_id FROM identity.operative_site_session l JOIN control_plane.contractor_practice_session p ON p.session_digest=l.practice_session_digest WHERE l.identity_session_id=$1", [identitySession])).rows[0].session_id as string;
  const c1 = await pool.connect();
  try {
    await c1.query("BEGIN"); await step(c1);
    const probe = await db.owner.connect();
    try {
      await probe.query("BEGIN");
      await expect(probe.query("SELECT 1 FROM control_plane.contractor_practice_session WHERE session_id=$1 FOR UPDATE NOWAIT", [practice])).rejects.toMatchObject({ code: "55P03" });
    } finally { await probe.query("ROLLBACK").catch(() => undefined); probe.release(); }
    await c1.query("COMMIT");
  } catch (e) { await c1.query("ROLLBACK").catch(() => undefined); throw e; } finally { c1.release(); }
}
it("C4b lock order (0806): member removal also holds the linked practice session before COMMIT", async () => {
  const o = await member(), a = await add(o, "A"), r = await redeemLinked(a.code.selector, a.code.secret);
  await practiceHeldBeforeCommit(r.session!, c => c.query("SELECT identity.member_remove($1,$2,$3)", [o.digest, o.tenant, a.result.membershipId]));
  expect(await sitePractice(r.site!)).toEqual([]);
});
it("C4b lock order (0806): turning on SSO-required holds the linked practice session before COMMIT (pre-review P1)", async () => {
  const o = await member(), a = await add(o, "A"), r = await redeemLinked(a.code.selector, a.code.secret);
  // The trigger function an SSO-required insert fires, on a synthetic one-connection table (as in the SSO test above).
  await practiceHeldBeforeCommit(r.session!, async c => {
    await c.query("CREATE TEMP TABLE sso_lock_fixture(tenant_id uuid) ON COMMIT DROP");
    await c.query("CREATE TRIGGER sso_lock_fixture_t AFTER INSERT ON sso_lock_fixture FOR EACH ROW EXECUTE FUNCTION identity.operative_codes_on_sso()");
    await c.query("INSERT INTO sso_lock_fixture VALUES($1)", [o.tenant]);
  }, db.owner);
  expect(await sitePractice(r.site!)).toEqual([]);
});

// 0810 (C4 P2-2, defence in depth): jobguard_session_lookup reads code_only_user and operative_session only inside the
// LP-11 identity scope its own definers set: a company's operatives in that company's scope, one session in that session's
// scope, nothing without a scope. The definer paths (redeem, then the session's memberships) still work.
it("0810: the session-lookup role sees code-only operatives and operative sessions only in the identity scope", async () => {
  const a = await member(), b = await member();
  const ka = await add(a, "Kofi"), kb = await add(b, "Bea");
  const ra = await redeem(ka.code.selector, ka.code.secret), rb = await redeem(kb.code.selector, kb.code.secret);
  expect((await memberships(ra.token!)).map(m => m.id)).toEqual([ka.result.membershipId]);
  expect((await memberships(rb.token!)).map(m => m.id)).toEqual([kb.result.membershipId]);
  const sessionOf = async (token: string) => (await db.owner.query("SELECT id FROM identity.session WHERE token_digest=$1", [token])).rows[0].id as string;
  const [sa, sb] = [await sessionOf(ra.token!), await sessionOf(rb.token!)];
  const asLookup = async (tenant: string | null, session: string | null) => {
    const c = await db.owner.connect();
    try {
      await c.query("BEGIN");
      if (tenant || session) await c.query("SELECT app.lp11_set_identity_scope($1,$2)", [tenant, session]);
      await c.query("SET LOCAL ROLE jobguard_session_lookup");
      const users = (await c.query("SELECT membership_id FROM identity.code_only_user WHERE membership_id=ANY($1::uuid[]) ORDER BY 1", [[ka.result.membershipId, kb.result.membershipId]])).rows.map(r => r.membership_id);
      const sessions = (await c.query("SELECT session_id FROM identity.operative_session WHERE session_id=ANY($1::uuid[]) ORDER BY 1", [[sa, sb]])).rows.map(r => r.session_id);
      return { users, sessions };
    } finally { await c.query("ROLLBACK"); c.release(); }
  };
  expect(await asLookup(null, null)).toEqual({ users: [], sessions: [] });
  expect(await asLookup(a.tenant, null)).toEqual({ users: [ka.result.membershipId], sessions: [] });
  expect(await asLookup(b.tenant, null)).toEqual({ users: [kb.result.membershipId], sessions: [] });
  expect(await asLookup(null, sa)).toEqual({ users: [], sessions: [sa] });
  expect(await asLookup(b.tenant, sb)).toEqual({ users: [kb.result.membershipId], sessions: [sb] });
  const rls = (await db.owner.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid IN ('identity.code_only_user'::regclass,'identity.operative_session'::regclass) ORDER BY 1")).rows;
  expect(rls).toEqual([{ relname: "code_only_user", relrowsecurity: true, relforcerowsecurity: false }, { relname: "operative_session", relrowsecurity: true, relforcerowsecurity: false }]);
});

it("0811: every access-code lookup carries the tenant key, and roster, reissue limit and revoke still work", async () => {
  const index = (await db.owner.query("SELECT indexdef FROM pg_indexes WHERE schemaname='identity' AND indexname='operative_access_code_one_open'")).rows[0].indexdef as string;
  expect(index).toContain("(tenant_id, membership_id)");
  const body = async (sig: string) => (await db.owner.query("SELECT pg_get_functiondef($1::regprocedure) d", [sig])).rows[0].d as string;
  expect(await body("identity.operative_revoke_access(uuid,uuid,text,boolean)")).toContain("WHERE tenant_id=p_tenant AND membership_id=p_membership AND consumed_at IS NULL");
  expect(await body("identity.operative_issue_code(char,uuid,uuid,uuid,text,text,integer)")).toContain("WHERE c.tenant_id=p_tenant AND c.membership_id=p_membership");
  expect((await body("identity.operative_roster(char,uuid)")).split("(a.tenant_id,a.membership_id)=(c.tenant_id,c.membership_id)").length).toBe(3);

  const o = await member(), k = await add(o, "Kofi"), m = k.result.membershipId as string;
  const roster = async () => (await tx(async c => (await c.query("SELECT identity.operative_roster($1,$2) r", [o.digest,o.tenant])).rows[0].r)).operatives[0];
  expect((await roster()).openCodeExpiresAt).not.toBeNull();
  expect((await roster()).lastSignInAt).toBeNull();
  expect((await redeem(k.code.selector, k.code.secret)).outcome).toBe("session");
  expect((await roster()).lastSignInAt).not.toBeNull();
  // add issued one code this hour; four reissues reach the limit of five, the sixth is refused.
  for (let n = 0; n < 4; n++) await issue(o, m);
  await expect(issue(o, m)).rejects.toMatchObject({ message: expect.stringContaining("OPERATIVE_REISSUE_LIMIT") });
  expect((await roster()).openCodeExpiresAt).not.toBeNull();
  await ownerCall("operative_sign_out_everywhere", o, m);
  expect((await db.owner.query("SELECT count(*)::int n FROM identity.operative_access_code WHERE tenant_id=$1 AND membership_id=$2 AND consumed_at IS NULL AND revoked_at IS NULL", [o.tenant,m])).rows[0].n).toBe(0);
  expect((await roster()).openCodeExpiresAt).toBeNull();
});

// 0814 (#1302 P2): a phone sign-out locks its linked practice session before the identity session row, the same
// order as sign-out-everywhere (0806), so the two cannot deadlock.
it("0814: the phone sign-out lock takes the linked practice session first, and only the identity service may call it", async () => {
  const o = await member(), a = await add(o, "A"), r = await redeemLinked(a.code.selector, a.code.secret);
  const practice = (await db.owner.query("SELECT p.session_id FROM identity.operative_site_session l JOIN control_plane.contractor_practice_session p ON p.session_digest=l.practice_session_digest WHERE l.identity_session_id=$1", [r.session])).rows[0].session_id as string;
  // Another transaction holds the phone's identity session row (as sign-out-everywhere does after its practice lock).
  const holder = await db.owner.connect(), c1 = await db.identity.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM identity.session WHERE id=$1 FOR UPDATE", [r.session]);
    await c1.query("BEGIN");
    await c1.query("SET LOCAL lock_timeout='3s'");
    // The lock never touches the identity session row, so it does not wait for the holder.
    await c1.query("SELECT identity.operative_lock_linked_practice($1)", [r.token]);
    const probe = await db.owner.connect();
    try {
      await probe.query("BEGIN");
      await expect(probe.query("SELECT 1 FROM control_plane.contractor_practice_session WHERE session_id=$1 FOR UPDATE NOWAIT", [practice])).rejects.toMatchObject({ code: "55P03" });
    } finally { await probe.query("ROLLBACK").catch(() => undefined); probe.release(); }
    await holder.query("ROLLBACK");
    await c1.query("UPDATE identity.session SET revoked_at=clock_timestamp() WHERE token_digest=$1 AND revoked_at IS NULL", [r.token]);
    await c1.query("COMMIT");
  } catch (e) { await c1.query("ROLLBACK").catch(() => undefined); await holder.query("ROLLBACK").catch(() => undefined); throw e; }
  finally { c1.release(); holder.release(); }
  expect(await sitePractice(r.site!)).toEqual([]);
  // A session with no linked practice session locks nothing and succeeds; the runtime role cannot call it.
  await tx(c => c.query("SELECT identity.operative_lock_linked_practice($1)", [o.digest]));
  await expect(db.runtime.query("SELECT identity.operative_lock_linked_practice($1)", [o.digest])).rejects.toMatchObject({ code: "42501" });
});

it("0814: the identity service's phone sign-out takes the practice lock before it waits on the session row", async () => {
  const o = await member(), a = await add(o, "A"), provider = new PersistedAuthProvider(new IdentityRepository(db.identity), "s".repeat(40));
  // Redeem with the session digest the identity service computes, so its own sign-out finds this session.
  const token = randomBytes(32).toString("base64url"), session = randomUUID(), site = randomUUID();
  await tx(async c => {
    const begin = (await c.query("SELECT * FROM identity.operative_redeem_begin($1,$2,10)", [a.code.selector, ip()])).rows[0];
    const finish = (await c.query("SELECT * FROM identity.operative_redeem_finish($1,$2,$3,$4,$5,$6,NULL)", [begin.code_id, a.code.selector, digestOf(a.code.selector, a.code.secret), session, provider.digest(`session:${token}`), "csrf-fictional-token-0000"])).rows[0];
    expect(finish.outcome).toBe("session");
    await c.query("SELECT identity.operative_site_session($1,$2)", [session, site]);
  });
  const practice = (await db.owner.query("SELECT p.session_id FROM identity.operative_site_session l JOIN control_plane.contractor_practice_session p ON p.session_digest=l.practice_session_digest WHERE l.identity_session_id=$1", [session])).rows[0].session_id as string;
  const holder = await db.owner.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM identity.session WHERE id=$1 FOR UPDATE", [session]);
    const signOut = provider.revokeSession(token);
    // While the sign-out waits on the held session row it already holds the practice row (0814's order).
    const probe = await db.owner.connect();
    try {
      await expect.poll(async () => {
        await probe.query("BEGIN");
        try { await probe.query("SELECT 1 FROM control_plane.contractor_practice_session WHERE session_id=$1 FOR UPDATE NOWAIT", [practice]); return "free"; }
        catch (e) { return (e as { code?: string }).code; } finally { await probe.query("ROLLBACK"); }
      }, { timeout: 5000, interval: 100 }).toBe("55P03");
    } finally { probe.release(); }
    await holder.query("ROLLBACK");
    await signOut;
  } finally { await holder.query("ROLLBACK").catch(() => undefined); holder.release(); }
  expect((await db.owner.query("SELECT revoked_at IS NOT NULL r FROM identity.session WHERE id=$1", [session])).rows[0].r).toBe(true);
  expect(await sitePractice(site)).toEqual([]);
});
