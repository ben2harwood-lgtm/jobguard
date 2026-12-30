// DB-E16: what an operative is told about their work. Two operatives and two companies on real PostgreSQL. Made-up data only.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { siteAssignedJobsV2, siteMyExtrasV1 } from "@jobguard/core";
import { ExtraApprovalRepository, SiteVisitRepository, type AuthenticatedMembership } from "../src/index.js";
import { approveInput, chainWorld, submitted, type ChainWorld } from "./extra-approval-chain-fixtures.js";
import { decideV1, latestDecisionOf, orderRevisionOf } from "./extra-price-v2-fixtures.js";
import { cluster, extraOrder, invite, reviseOrder, visitFixture, type Cluster, type VisitFixture } from "./site-visit-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";

let c: Cluster, visits: SiteVisitRepository;
beforeAll(async () => { c = await cluster(); visits = new SiteVisitRepository(c.runtime); }, 120_000);
afterAll(async () => { await c?.close(); });

const head = { environment: "synthetic_demo", realExternalActions: 0 };
/** Every key anywhere in an answer: a price, a resident or a contact must not be there under any name. */
const keys = (value: unknown): string[] => value && typeof value === "object" ? Object.entries(value).flatMap(([key, inner]) => [...(Array.isArray(value) ? [] : [key]), ...keys(inner)]) : [];

describe("DB-E16 the operative's jobs", () => {
  const read = async (f: VisitFixture, member: AuthenticatedMembership) => visits.assignedJobsWithDetails(await testActorContext(c.admin, f.ctx, member), member);
  const stored = async (tenantId: string, jobId: string) => ({
    site: (await c.admin.query(`SELECT s.payload FROM app.job_party_current p JOIN app.job_party_binding b ON b.tenant_id=p.tenant_id AND b.id=p.binding_id
      JOIN app.site_revision s ON s.tenant_id=b.tenant_id AND s.id=b.site_revision_id WHERE p.tenant_id=$1 AND p.job_id=$2`, [tenantId, jobId])).rows[0].payload as { unit?: string; addressLines: string[]; town: string; postcode: string },
    lines: (await c.admin.query(`SELECT i.description,l.quantity,l.unit FROM app.work_order w JOIN app.work_order_current r ON r.tenant_id=w.tenant_id AND r.work_order_id=w.id
      JOIN app.work_order_line l ON l.tenant_id=r.tenant_id AND l.revision_id=r.revision_id JOIN app.sor_item i ON i.tenant_id=l.tenant_id AND i.version_id=l.sor_version_id AND i.code=l.sor_code
      WHERE w.tenant_id=$1 AND w.job_id=$2 ORDER BY l.position`, [tenantId, jobId])).rows as Array<{ description: string; quantity: string; unit: string }>,
  });

  it("each of two operatives gets the place and the ordered work of their own jobs only, and another company's of neither", async () => {
    const f = await visitFixture(c), foreign = await visitFixture(c), one = f.members.operative.member;
    const two = (await invite(c, f, "operative", { kind: "team", id: f.demo.teamId })).member;
    const theirs = await extraOrder(c, f, 2, [two.membershipId]);
    const mine = await read(f, one), other = await read(f, two), abroad = await read(foreign, foreign.members.operative.member);
    expect(mine.jobs.map(job => job.jobId)).toEqual([f.jobId]);
    expect(other.jobs.map(job => job.jobId)).toEqual([theirs.jobId]);
    expect(abroad.jobs.map(job => job.jobId)).toEqual([foreign.jobId]);
    for (const [tenantId, list] of [[f.p.tenantId, mine], [f.p.tenantId, other], [foreign.p.tenantId, abroad]] as const) for (const job of list.jobs) {
      const { site, lines } = await stored(tenantId, job.jobId);
      expect(job.place).toEqual({ lines: [...(site.unit ? [site.unit] : []), ...site.addressLines], town: site.town, postcode: site.postcode });
      expect(lines.length).toBeGreaterThan(0);
      expect([job.orderedWork, job.orderedWorkCount]).toEqual([lines, lines.length]);
    }
    // The phone's v1 list is unchanged: no place and no ordered work.
    expect(Object.keys((await visits.assignedJobs(await testActorContext(c.admin, f.ctx, one), one)).jobs[0]!)).not.toEqual(expect.arrayContaining(["place"]));
    await expect(visits.assignedJobsWithDetails(await testActorContext(c.admin, foreign.ctx, foreign.members.operative.member), one)).rejects.toMatchObject({ code: "VISIT_FORBIDDEN" });
    const body = siteAssignedJobsV2.parse({ version: "site-assigned-jobs.v2", ...head, ...mine });
    expect(keys(body).filter(key => /pence|price|rate|^net|total|resident|contact|email|phone|customer/iu.test(key))).toEqual([]);
  });

  it("stops at the first twenty lines and says how many there are; a job taken away takes its address with it", async () => {
    const f = await visitFixture(c), member = f.members.operative.member;
    const line = (await c.admin.query("SELECT i.code FROM app.sor_item i JOIN app.work_order_revision r ON r.tenant_id=i.tenant_id AND r.sor_version_id=i.version_id WHERE i.tenant_id=$1 ORDER BY i.code LIMIT 1", [f.p.tenantId])).rows[0].code as string;
    await reviseOrder(c, f, 2, [member.membershipId], { lines: Array.from({ length: 23 }, (_, i) => ({ clientLineReference: `L${i + 1}`, sorCode: line, quantity: String(i + 1) })) });
    const [job] = (await read(f, member)).jobs;
    expect(job!.orderedWork.map(item => item.quantity)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
    expect(job!.orderedWorkCount).toBe(23);
    await reviseOrder(c, f, 3, [f.named.member.membershipId]);
    expect((await read(f, member)).jobs).toEqual([]);
  });
});

describe("DB-E16 the operative's own extras", () => {
  let w: ChainWorld, repo: ExtraApprovalRepository;
  beforeAll(async () => { w = await chainWorld(c); repo = new ExtraApprovalRepository(c.runtime); }, 120_000);
  const as = async (member: AuthenticatedMembership) => testActorContext(c.admin, await w.ctx, member);
  const mine = async (member: AuthenticatedMembership) => visits.myExtras(await as(member), member);
  /** A priced extra raised by this role and rejected with a reason and a note that names a price. */
  async function rejected(raiser: "operative" | "supervisor") {
    const s = await submitted(c, w, 50000, raiser), surveyor = w.members.surveyor.member, approver = raiser === "supervisor" ? w.supervisor2.member : w.members.supervisor.member;
    const binding = (await c.admin.query("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [s.requestId])).rows[0].binding_id as string;
    if ((await c.admin.query("SELECT app.xa_entitlement_blocked($1,$2,$3,$4) b", [w.p.tenantId, s.jobId, s.extraId, binding])).rows[0].b)
      await repo.decideEntitlement(await as(surveyor), surveyor, decideV1({ jobId: s.jobId, extraId: s.extraId, bindingId: binding, workOrderRevisionId: await orderRevisionOf(c, s.jobId), expectedDecisionNumber: await latestDecisionOf(c, s.extraId) }, "additional", "not_on_order"));
    await repo.rejectExtra(await as(approver), approver, { ...approveInput(s, 0), commandId: randomUUID(), version: "reject-extra.v2", extraId: s.extraId, reasonCode: "price_too_high", note: "No more than £300 for this." });
    return s;
  }

  it("says why an extra was refused, without the price or the approver's note", async () => {
    const s = await rejected("operative"), operative = w.members.operative.member;
    const list = await mine(operative), found = list.extras.find(extra => extra.extraId === s.extraId);
    expect(found).toMatchObject({ outcome: "rejected", rejectionReason: "price_too_high", quotedPence: null });
    const body = JSON.stringify(siteMyExtrasV1.parse({ version: "site-my-extras.v1", ...head, ...list }));
    expect(body).not.toMatch(/50000|500\.00|£|No more than/u);
    // Another operative of the company, and another company's operative, never see it.
    expect((await mine(w.unassigned.member)).extras).toEqual([]);
    const foreign = await visitFixture(c), outsider = foreign.members.operative.member;
    expect((await visits.myExtras(await testActorContext(c.admin, foreign.ctx, outsider), outsider)).extras).toEqual([]);
  });

  it("a supervisor's own extra keeps its price: only an operative goes without", async () => {
    const s = await rejected("supervisor");
    expect((await mine(w.members.supervisor.member)).extras.find(extra => extra.extraId === s.extraId)).toMatchObject({ quotedPence: 50000, rejectionReason: "price_too_high" });
  });
});
