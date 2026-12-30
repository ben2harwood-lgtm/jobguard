// EP-C2 (docs/contracts/access-removal-v1.md, plan #1224 rev 4): removing access with an open practice session. The session
// stays unexpired; the next request refuses. Made-up data only. SSO, ordinary-session, sign-in-again, emergency and background
// doors are pinned by scim-deactivation-access.integration.test.ts; client links by extra-approval-chain; queued work by
// lp-10-worker-login (C2 block).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cluster, world } from "./contractor-billing-fixtures.js";
import { command } from "./site-extra-fixtures.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { approveInput, chainWorld, emailOf, newToken, submitted } from "./extra-approval-chain-fixtures.js";
import { transaction } from "./lp-job-doors-fixtures.js";
import { bindTestClient, testActorContext } from "./tenant-context-test-utils.js";
import { ActionExecutor, ExtraApprovalRepository, sha256Hex, ContractorRepository, contractorSessionContext, readExtraDuplicateCandidates } from "../src/index.js";

let c: Awaited<ReturnType<typeof cluster>>;
beforeAll(async () => { c = await cluster(); }, 240_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });
const refused = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string }) => e.code ?? e.message ?? "error");

describe("EP-C2 removal takes effect on the next request of an open practice session", () => {
  const removals = {
    membership_revoked: (t: string, m: string) => c.admin.query("UPDATE app.membership SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [t, m]),
    membership_expired: (t: string, m: string) => c.admin.query("UPDATE app.membership SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2", [t, m]),
    contractor_revoked: (t: string, m: string) => c.admin.query("INSERT INTO app.contractor_membership_revocation(tenant_id,id,membership_id) VALUES($1,$2,$3)", [t, randomUUID(), m]),
    grants_revoked: (t: string, m: string) => c.admin.query(`INSERT INTO app.role_grant_revocation(tenant_id,id,grant_id)
      SELECT g.tenant_id,gen_random_uuid(),g.id FROM app.role_grant g WHERE g.tenant_id=$1 AND g.membership_id=$2
      AND NOT EXISTS(SELECT 1 FROM app.role_grant_revocation r WHERE (r.tenant_id,r.grant_id)=(g.tenant_id,g.id))`, [t, m]),
  } as const;
  it.each(Object.keys(removals) as (keyof typeof removals)[])("%s: the unexpired session's next read refuses, another company keeps working", async kind => {
    const a = await world(c), b = await world(c);
    // Both sessions work before the removal.
    expect(await refused(a.repo.read(a.ctx, a.session, a.s.jobId))).toBe("ok");
    const finance = a.w.members.finance.member.membershipId;
    await removals[kind](a.w.p.tenantId, finance);
    const session = (await c.admin.query("SELECT expires_at>clock_timestamp() live, revoked_at FROM control_plane.contractor_practice_session WHERE session_id=$1", [a.session])).rows[0];
    expect(session.live).toBe(true);
    expect(await refused(a.repo.read(a.ctx, a.session, a.s.jobId))).not.toBe("ok");
    // The other company is untouched.
    expect(await refused(b.repo.read(b.ctx, b.session, b.s.jobId))).toBe("ok");
  });

  it("a read already running when the removal commits is not required to fail; the next read refuses", async () => {
    const a = await world(c);
    const finance = a.w.members.finance.member.membershipId;
    const inFlight = a.repo.read(a.ctx, a.session, a.s.jobId);
    // The removal commits while (or just after) the first read runs: whichever order the database gives, the first read's
    // outcome is decided by its own checks, and the read that starts after the commit must refuse.
    await removals.membership_revoked(a.w.p.tenantId, finance);
    await inFlight.catch(() => undefined);
    expect(await refused(a.repo.read(a.ctx, a.session, a.s.jobId))).not.toBe("ok");
  });
});

// H3-7.2 (docs/planning/enterprise-r1-h3-acceptance-v1.md): Priya, a team-scoped supervisor, moves branch while her browser session is open.
// The move is the owner's grant.revoke of her team grant plus grant.create on the other branch's team. Enforcement point: grant revocation
// (contract table "Ways access is removed"), checked on every request by xa_covers; the session itself stays valid.
describe("H3-7.2 a supervisor's branch move takes effect on her open browser session's next read", () => {
  it("reads the old branch's job before the move, gets the absent-job answer after it, and reads the new branch's job", async () => {
    const a = await world(c), priya = a.w.members.supervisor, session = randomUUID();
    await c.admin.query("INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at) SELECT $1,$2,$3,$4,$5,r.t,r.t+interval '7 days' FROM (SELECT clock_timestamp() t) r",
      [session, a.w.p.tenantId, priya.member.membershipId, priya.member.identityUserId, digestOf(session)]);
    // The browser path: the route resolves the session cookie into the member and the bound context on every request (duplicate-candidates transport).
    const browserRead = async (jobId: string) => {
      const actor = await new ContractorRepository(c.runtime).resolveSession(session);
      return readExtraDuplicateCandidates(c.runtime, await contractorSessionContext(c.runtime, session), actor, jobId);
    };
    expect(await refused(browserRead(a.s.jobId))).toBe("ok");
    expect(await refused(browserRead(a.w.otherJob))).toBe("NOT_FOUND");
    const absent = await refused(browserRead(randomUUID()));
    expect(absent).toBe("NOT_FOUND");
    await command(c, a.w, { kind: "grant.revoke", grantId: priya.grant });
    await command(c, a.w, { kind: "grant.create", membershipId: priya.member.membershipId, role: "supervisor", scope: { kind: "team", id: a.w.otherDemo.teamId }, contractId: null });
    const live = (await c.admin.query("SELECT expires_at>clock_timestamp() live, revoked_at FROM control_plane.contractor_practice_session WHERE session_id=$1", [session])).rows[0];
    expect(live).toEqual({ live: true, revoked_at: null });
    // Same answer as for a job that does not exist, so the old branch's job ids give nothing away.
    expect(await refused(browserRead(a.s.jobId))).toBe(absent);
    expect(await refused(browserRead(a.w.otherJob))).toBe("ok");
  });
});

describe("EP-C2 queued client approvals", () => {
  async function queueSend() {
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    const w = await chainWorld(c), context = await w.ctx, tenant = w.p.tenantId;
    const repo = new ExtraApprovalRepository(c.runtime), s = await submitted(c, w, 150000);
    for (const [step, actor] of [w.members.supervisor.member, w.supervisor2.member].entries()) {
      await repo.approveExtraStep(await testActorContext(c.admin, context, actor), actor, approveInput(s, step));
    }
    const sender = w.members.surveyor.member, approver = w.members.client_approver.member.membershipId;
    const { outboxActionId: id, linkId } = await repo.issueClientApproval(await testActorContext(c.admin, context, sender), sender, {
      version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
      approverMembershipId: approver, recipient: await emailOf(c, w, approver), linkToken: newToken(),
      signinDigest: sha256Hex(randomUUID()), expiresAt: new Date(Date.now() + 3600_000),
    });
    if (typeof id !== "string") throw new Error("Expected a queued client approval");
    const deliver = vi.fn(async () => ({ kind: "succeeded" as const, providerReference: `synthetic:${randomUUID()}` }));
    const executor = new ActionExecutor(c.runtime, new Map([["fake_email", {
      name: "fake_email" as const, supportsProviderDeduplication: true, deliver, reconcile: async () => "unknown" as const,
    }]]), { emit: () => undefined });
    const execute = (scope = context) => executor.execute(scope, id);
    const state = async () => (await c.admin.query(`SELECT status,
      (SELECT count(*)::int FROM app.action_attempt WHERE tenant_id=$1 AND action_id=$2) AS attempts,
      (SELECT count(*)::int FROM app.audit_event WHERE tenant_id=$1 AND subject_ref=$2::uuid::text
        AND event_type='outbox.authorization_revoked') AS cancellations
      FROM app.action_outbox WHERE tenant_id=$1 AND id=$2::uuid`, [tenant, id])).rows[0];
    const revoke = () => c.admin.query(`UPDATE app.action_authorization a SET revoked_at=clock_timestamp()
      FROM app.action_outbox o WHERE (o.tenant_id,o.id)=($1,$2) AND (a.tenant_id,a.id)=(o.tenant_id,o.authorization_id)`, [tenant, id]);
    const linkCurrent = () => transaction(c.admin, tenant, async db => {
      await bindTestClient(c.admin, db, tenant, sender.membershipId);
      return (await db.query("SELECT app.lp6d_xc_link_current($1) AS live", [linkId])).rows[0].live;
    });
    return { tenant, id, linkCurrent, context, execute, deliver, state, revoke };
  }

  it.each(["revoked", "expired"])("%s send authorization cancels once even when the client link is current", async kind => {
    const q = await queueSend();
    const change = kind === "revoked" ? await q.revoke() : await c.admin.query(
      "UPDATE app.action_outbox SET authorization_expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
      [q.tenant, q.id]);
    expect(change.rowCount).toBe(1);
    expect(await q.linkCurrent()).toBe(true);
    expect(await q.execute()).toEqual({ kind: "cancelled", code: "AUTHORIZATION_REVOKED" });
    const cancelled = { status: "cancelled", attempts: 0, cancellations: 1 };
    expect(await q.state()).toEqual(cancelled);
    expect(await q.execute()).toBeUndefined();
    expect(await q.state()).toEqual(cancelled);
    expect(q.deliver).not.toHaveBeenCalled();
  });

  it("cancelling one firm's send leaves another firm's queued work claimable only by its own firm", async () => {
    const a = await queueSend(), b = await queueSend();
    expect(a.tenant).not.toBe(b.tenant);
    await a.revoke();
    expect(await a.execute(b.context)).toBeUndefined();
    const pending = { status: "pending", attempts: 0, cancellations: 0 };
    expect(await a.state()).toEqual(pending);
    expect(await a.execute()).toEqual({ kind: "cancelled", code: "AUTHORIZATION_REVOKED" });
    expect(await b.execute(a.context)).toBeUndefined();
    expect(await b.state()).toEqual(pending);
    expect(b.deliver).not.toHaveBeenCalled();
    await b.execute();
    expect(await b.state()).toEqual({ status: "succeeded", attempts: 1, cancellations: 0 });
    expect(b.deliver).toHaveBeenCalledOnce();
    expect(a.deliver).not.toHaveBeenCalled();
    expect(await a.state()).toEqual({ status: "cancelled", attempts: 0, cancellations: 1 });
  });
});
