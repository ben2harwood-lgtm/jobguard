// EP-C2 (docs/contracts/access-removal-v1.md, plan #1224 rev 4): removing access with an open practice session. The session
// stays unexpired; the next request refuses. Made-up data only. SSO, ordinary-session, sign-in-again, emergency and background
// doors are pinned by scim-deactivation-access.integration.test.ts; client links by extra-approval-chain; queued work by
// lp-10-worker-login (C2 block).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cluster, world } from "./contractor-billing-fixtures.js";
import { command } from "./site-extra-fixtures.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { ContractorRepository, contractorSessionContext, readExtraDuplicateCandidates } from "../src/index.js";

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
