// C4d: the signed-in site member's own logged extras, for any synthetic company (the Northside list stays for Northside).
// Real PostgreSQL. Made-up data only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SiteVisitError } from "@jobguard/core";
import { SiteExtraRepository, SiteVisitRepository } from "../src/index.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { cluster, siteFixture, input, command, description, type SiteFixture } from "./site-extra-fixtures.js";
import type { Cluster } from "./extra-fixtures.js";
import type { AuthenticatedMembership } from "../src/index.js";

let c: Cluster, extras: SiteExtraRepository, visits: SiteVisitRepository;
beforeAll(async () => { c = await cluster(); extras = new SiteExtraRepository(c.runtime); visits = new SiteVisitRepository(c.runtime); }, 60_000);
afterAll(async () => { await c?.close(); });

async function log(f: SiteFixture, member: AuthenticatedMembership) {
  return extras.logSiteExtra(await testActorContext(c.admin, f.ctx, member), member, input(f));
}
async function mine(f: SiteFixture, member: AuthenticatedMembership) {
  return visits.myExtras(await testActorContext(c.admin, f.ctx, member), member);
}

describe("C4d my extras on the contractor site list", () => {
  it("an operative sees only their own extras, newest first, with state and order reference", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member, supervisor = f.members.supervisor.member;
    const first = await log(f, operative), second = await log(f, operative), theirs = await log(f, supervisor);
    const list = await mine(f, operative);
    expect(list.truncated).toBe(false);
    expect(list.extras.map(x => x.extraId)).toEqual([second.variationId, first.variationId]);
    const reference = (await c.admin.query("SELECT reference FROM app.work_order WHERE tenant_id=$1 AND job_id=$2", [f.p.tenantId, f.jobId])).rows[0]!.reference;
    expect(list.extras[0]).toEqual({ extraId: second.variationId, jobId: f.jobId, orderReference: reference, description, state: "logged", hasPhoto: false, residentConfirmed: false, quotedPence: null, outcome: null, rejectionReason: null });
    // The supervisor's own list holds only the supervisor's extra.
    const theirList = await mine(f, supervisor);
    expect(theirList.extras.map(x => x.extraId)).toEqual([theirs.variationId]);
    // Only an operative may record "proceeding before approval" (app.xa_proceed's role rule; #1501 Codex P2).
    expect([list.canRecordProceed, theirList.canRecordProceed]).toEqual([true, false]);
  });

  it("another company's member and a member with no extras see nothing of this company", async () => {
    const f = await siteFixture(c), other = await siteFixture(c);
    await log(f, f.members.operative.member);
    expect((await mine(other, other.members.operative.member)).extras).toEqual([]);
    expect((await mine(f, f.unassigned.member)).extras).toEqual([]);
  });

  it("an operative moved off the job's team no longer lists its extras", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member;
    await log(f, operative);
    expect((await mine(f, operative)).extras).toHaveLength(1);
    await command(c, f, { kind: "team.move", membershipId: operative.membershipId, fromTeamId: f.demo.teamId, toTeamId: f.otherDemo.teamId });
    expect((await mine(f, operative)).extras).toEqual([]);
  });

  it("a revoked member is refused like the other site reads", async () => {
    const f = await siteFixture(c), operative = f.members.operative.member;
    await log(f, operative);
    await c.admin.query("UPDATE app.membership SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [f.p.tenantId, operative.membershipId]);
    const error = await mine(f, operative).then(() => { throw new Error("unexpected success"); }, e => e as Error);
    expect(error).toBeInstanceOf(SiteVisitError);
    expect((error as SiteVisitError).code).toBe("VISIT_FORBIDDEN");
  });

  it("a context for another company is refused, never read", async () => {
    const f = await siteFixture(c), other = await siteFixture(c), operative = f.members.operative.member;
    await log(f, operative);
    const foreign = await testActorContext(c.admin, other.ctx, other.members.operative.member);
    await expect(visits.myExtras(foreign, operative)).rejects.toMatchObject({ code: "VISIT_FORBIDDEN" });
  });
});
