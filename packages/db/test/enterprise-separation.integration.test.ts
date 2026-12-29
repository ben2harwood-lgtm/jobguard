// EP-C5: wrong-company and wrong-scope proofs for the contractor routes that had none (apps/api separation registry).
// Real PostgreSQL 16, made-up data only. Each case runs the same call as the in-scope member first (the control), then
// shows that another company's member and a same-company member outside the job's branch get the answer an unknown
// id gets, and that nothing is written in either company.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ContractorBillingDelivery, ContractorPartyRepository, ExtraApprovalRepository, JobSchedulingRepository, SiteExtraRepository, SorIncludesRepository, SorRepository, WorkOrderRepository, demoFile, demoRow, type AuthenticatedMembership } from "../src/index.js";
import { world as billingWorld } from "./contractor-billing-fixtures.js";
import { approveInput, chainWorld, cluster, submitted, type ChainWorld, type Cluster } from "./extra-approval-chain-fixtures.js";
import { decideV1, latestDecisionOf, orderRevisionOf, priceV2 } from "./extra-price-v2-fixtures.js";
import { raiseOn } from "./extra-approval-chain-fixtures.js";
import { invite } from "./site-extra-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { memberSessionPrincipal } from "./contractor-practice-session-fixtures.js";

let c: Cluster, a: ChainWorld, b: ChainWorld;
const repo = () => new ExtraApprovalRepository(c.runtime);
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string }) => e.code ?? e.message ?? String(e));
/** The member acting through its own persisted session credential, as the route does. */
const session = async (w: ChainWorld, m: AuthenticatedMembership) => await memberSessionPrincipal(c.admin, c.runtime, w.p.tenantId, m.membershipId) as AuthenticatedMembership;
const as = async (w: ChainWorld, m: AuthenticatedMembership) => testActorContext(c.admin, await w.ctx, m);
const q = async (sql: string, args: unknown[] = []) => (await c.admin.query(sql, args)).rows;
/** Rows a refused call could have written, per company: commercial facts, receipts and the audit chain. */
const written = async (w: ChainWorld) => (await q(`SELECT
  (SELECT count(*) FROM app.extra_entitlement_decision WHERE tenant_id=$1)::int decisions,
  (SELECT count(*) FROM app.extra_approval_request WHERE tenant_id=$1)::int requests,
  (SELECT count(*) FROM app.extra_approval_outcome WHERE tenant_id=$1)::int outcomes,
  (SELECT count(*) FROM app.sor_version WHERE tenant_id=$1)::int sor_versions,
  (SELECT count(*) FROM app.command_receipt WHERE tenant_id=$1)::int receipts,
  (SELECT count(*) FROM app.audit_event WHERE tenant_id=$1)::int audit`, [w.p.tenantId]))[0];
/** An outsider's answer for the real extra equals its answer for an id that does not exist: refused, and no existence oracle. */
const sameAsUnknown = async (label: string, expected: string, real: () => Promise<unknown>, unknown: () => Promise<unknown>) => {
  const [seen, absent] = [await code(real()), await code(unknown())];
  // The domain refusal itself, so two identical harness errors cannot pass as "the same answer".
  expect(seen, label).toBe(expected);
  expect(absent, `${label}: real id answers like an unknown id`).toBe(expected);
};
const untouched = async (run: () => Promise<void>) => {
  const before = [await written(a), await written(b)];
  await run();
  expect([await written(a), await written(b)]).toEqual(before);
};

beforeAll(async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  c = await cluster(); a = await chainWorld(c); b = await chainWorld(c);
}, 300_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

/** A free-text extra on company A's demo job, quoted by A's surveyor and submitted: ready for an entitlement decision. */
async function quoted(net: number) {
  const jobId = a.jobId, extraId = await raiseOn(c, a, jobId), surveyor = a.members.surveyor.member;
  const priced = await repo().priceExtra(await as(a, surveyor), surveyor, priceV2({ commandId: randomUUID(), jobId, extraId, netPence: net }));
  const sup = a.members.supervisor.member;
  const s = await repo().submitExtra(await as(a, sup), sup, { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId });
  return { jobId, extraId, bindingId: String(priced.bindingId), requestId: String(s.requestId) };
}

describe("EP-C5 separation gaps", () => {
  it("C5-G3 entitlement decision: another company's surveyor and another branch's surveyor get the unknown-extra answer and write nothing", async () => {
    const s = await quoted(31000);
    const input = async () => decideV1({ ...s, workOrderRevisionId: await orderRevisionOf(c, s.jobId), expectedDecisionNumber: await latestDecisionOf(c, s.extraId) }, "additional", "not_on_order");
    const unknownInput = async () => decideV1({ ...s, extraId: randomUUID(), workOrderRevisionId: await orderRevisionOf(c, s.jobId), expectedDecisionNumber: 0 }, "additional", "not_on_order");
    await untouched(async () => {
      const foreign = b.members.surveyor.member, branch = a.otherSurveyor.member;
      await sameAsUnknown("another company", "PERMISSION_DENIED", async () => repo().decideEntitlement(await as(b, foreign), foreign, await input()), async () => repo().decideEntitlement(await as(b, foreign), foreign, await unknownInput()));
      await sameAsUnknown("another branch", "PERMISSION_DENIED", async () => repo().decideEntitlement(await as(a, branch), branch, await input()), async () => repo().decideEntitlement(await as(a, branch), branch, await unknownInput()));
      // A forged context: company B's member presented with company A's tenant context is refused before any read.
      expect(await code(repo().decideEntitlement(await as(a, foreign), foreign, await input())), "forged context").not.toBe("ok");
    });
    // Control: the job's own surveyor decides the same extra.
    expect(await code(repo().decideEntitlement(await as(a, a.members.surveyor.member), a.members.surveyor.member, await input()))).toBe("ok");
  }, 120_000);

  it("C5-G9 contractor rejection: another company's supervisor and another team's supervisor cannot reject a request and write nothing", async () => {
    const s = await submitted(c, a, 42000);
    const input = (extraId = s.extraId) => ({ ...approveInput(s, 0), commandId: randomUUID(), version: "reject-extra.v2", extraId, reasonCode: "price_too_high" });
    const sup = a.members.supervisor.member, unknown = () => ({ ...input(randomUUID()), requestId: randomUUID() });
    await untouched(async () => {
      const foreign = b.members.supervisor.member, team = a.otherSupervisor.member;
      await sameAsUnknown("another company", "PERMISSION_DENIED", async () => repo().rejectExtra(await as(b, foreign), foreign, input()), async () => repo().rejectExtra(await as(b, foreign), foreign, unknown()));
      // Same company, another team: since #1214 the job cover is checked first, so a real and an unknown request get the same answer.
      await sameAsUnknown("another team", "PERMISSION_DENIED", async () => repo().rejectExtra(await as(a, team), team, input()), async () => repo().rejectExtra(await as(a, team), team, unknown()));
    });
    expect(await code(repo().rejectExtra(await as(a, sup), sup, input()))).toBe("ok");
  }, 120_000);

  it("C5-G4 held price correction: another company's and another branch's surveyor get the unknown-extra answer and write nothing", async () => {
    // A captured gutter claim, submitted; the client's import then instructs part of it, so the request is held for re-pricing.
    const n = a.nextOrder++, op = a.members.operative.member, sup = a.members.supervisor.member, surveyor = a.members.surveyor.member;
    await new WorkOrderRepository(c.runtime).importCsv(a.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(a.demo, n)]) });
    const jobId = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1", [a.p.tenantId]))[0].job_id as string;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(a, op), op, { commandId: randomUUID(), jobId, sorCode: "CLEAR-GUTTER", quantity: "10", note: "Fictional gutter" });
    const r = await repo().submitExtra(await as(a, sup), sup, { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId: x.variationId });
    await new WorkOrderRepository(c.runtime).importCsv(a.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(a.demo, n, { expectedRevision: 1, lines: [...(demoRow(a.demo, n).lines as unknown[]), { clientLineReference: "L3", sorCode: "CLEAR-GUTTER", quantity: "6" }] })]) });
    const input = async (extraId = x.variationId) => ({ version: "correct-held-extra.v1", commandId: randomUUID(), jobId, extraId, answersRequestId: String(r.requestId),
      workOrderRevisionId: await orderRevisionOf(c, jobId), basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "10" }, reason: "quantity_corrected" });
    await untouched(async () => {
      const foreign = b.members.surveyor.member, branch = a.otherSurveyor.member;
      await sameAsUnknown("another company", "PERMISSION_DENIED", async () => repo().correctHeldExtra(await as(b, foreign), foreign, await input()), async () => repo().correctHeldExtra(await as(b, foreign), foreign, await input(randomUUID())));
      await sameAsUnknown("another branch", "PERMISSION_DENIED", async () => repo().correctHeldExtra(await as(a, branch), branch, await input()), async () => repo().correctHeldExtra(await as(a, branch), branch, await input(randomUUID())));
    });
    expect(await code(repo().correctHeldExtra(await as(a, surveyor), surveyor, await input()))).toBe("ok");
  }, 120_000);

  it("C5-G2 rate-list versions: each company lists only its own, and an import naming another company's schedule id stays in the importer's company", async () => {
    const rates = new SorRepository(c.runtime);
    const own = (await rates.list(a.p)).versions, theirs = (await rates.list(b.p)).versions;
    expect(own.length).toBeGreaterThan(0);
    expect(theirs.length).toBeGreaterThan(0);
    const ids = (v: typeof own) => new Set(v.flatMap(x => [x.id, x.scheduleId]));
    for (const id of ids(own)) expect(ids(theirs).has(id), "company B sees none of company A's versions or schedules").toBe(false);
    const body = { version: "sor-version-import.v1", environment: "synthetic_demo", commandId: randomUUID(), scheduleId: a.demo.scheduleId, reference: "Fictional foreign import",
      effectiveFrom: "2027-02-01", items: [{ code: "FOREIGN-1", description: "Fictional item", unit: "each", rate: { pence: 100, currency: "GBP" } }] };
    // Company B naming company A's schedule id creates nothing in company A: ids are company-scoped, so the version lands in
    // company B's own schedule of that id and company A's schedule, versions and audit are unchanged.
    const aBefore = await written(a);
    const versionsOfA = async () => q("SELECT id FROM app.sor_version WHERE tenant_id=$1 AND schedule_id=$2 ORDER BY id", [a.p.tenantId, a.demo.scheduleId]);
    const aVersions = await versionsOfA();
    const result = await rates.importVersion(b.p, body);
    expect(await q("SELECT tenant_id FROM app.sor_version WHERE id=$1", [result.versionId])).toEqual([{ tenant_id: b.p.tenantId }]);
    expect(await written(a)).toEqual(aBefore);
    expect(await versionsOfA()).toEqual(aVersions);
    expect((await rates.list(a.p)).versions.some(v => v.id === result.versionId)).toBe(false);
    await untouched(async () => {
      // Company B's member presented as company A's tenant: refused before any read or write.
      expect(await code(rates.importVersion({ ...b.p, tenantId: a.p.tenantId }, { ...body, commandId: randomUUID() })), "forged import").not.toBe("ok");
      expect(await code(rates.list({ ...b.p, tenantId: a.p.tenantId })), "forged list").not.toBe("ok");
    });
    // The route sends sor-version-import.v2 (includes text) to SorIncludesRepository: the same separation holds there.
    const ratesV2 = new SorIncludesRepository(c.runtime);
    const v2 = { ...body, version: "sor-version-import.v2", items: [{ ...body.items[0]!, includes: "Fictional foreign includes" }] };
    const resultV2 = await ratesV2.importVersion(b.p, { ...v2, commandId: randomUUID(), effectiveFrom: "2027-03-01" });
    expect(await q("SELECT tenant_id FROM app.sor_version WHERE id=$1", [resultV2.versionId])).toEqual([{ tenant_id: b.p.tenantId }]);
    expect(await written(a)).toEqual(aBefore);
    expect(await versionsOfA()).toEqual(aVersions);
    await untouched(async () => {
      expect(await code(ratesV2.importVersion({ ...b.p, tenantId: a.p.tenantId }, { ...v2, commandId: randomUUID() })), "forged v2 import").not.toBe("ok");
    });
    // Company A's own v2 version with a known item and includes text: A reads it; B gets NOT_FOUND for that exact version and code.
    const ownV2 = await ratesV2.importVersion(a.p, { ...v2, commandId: randomUUID(), effectiveFrom: "2027-05-01",
      items: [{ code: "A-ONLY-1", description: "Fictional A item", unit: "each", rate: { pence: 100, currency: "GBP" }, includes: "Fictional A includes" }] });
    expect((await ratesV2.itemIncludes(a.p, ownV2.versionId, "A-ONLY-1")).includes).toBe("Fictional A includes");
    await untouched(async () => {
      expect(await code(ratesV2.itemIncludes(b.p, ownV2.versionId, "A-ONLY-1")), "v2 includes of A's version").toBe(await code(ratesV2.itemIncludes(b.p, randomUUID(), "A-ONLY-1")));
      expect(await code(ratesV2.itemIncludes(b.p, ownV2.versionId, "A-ONLY-1"))).not.toBe("ok");
    });
    // Control: company A's owner imports into its own schedule, through both versions.
    expect(await code(rates.importVersion(a.p, { ...body, commandId: randomUUID() }))).toBe("ok");
    expect(await code(ratesV2.importVersion(a.p, { ...v2, commandId: randomUUID(), effectiveFrom: "2027-04-01" }))).toBe("ok");
  }, 120_000);

  it("C5-G5 resident contact: another company's supervisor and another team's supervisor get the unknown-job answer and write nothing", async () => {
    const parties = new ContractorPartyRepository(c.runtime), sup = a.members.supervisor.member, n = a.nextOrder++;
    const canary = { kind: "contact", contact: { version: "resident-contact.v1", name: "Fictional C5 Resident", phone: "00000999777", email: "c5-canary@resident-canary.invalid" } };
    const imported = await new WorkOrderRepository(c.runtime).importCsv(a.p, { commandId: randomUUID(), name: "fictional-c5.csv", kind: "csv",
      csv: demoFile([demoRow(a.demo, n, { resident: canary, teamId: a.demo.teamId })]) });
    expect(imported.rows[0]).toMatchObject({ outcome: "created" });
    const jobId = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND id=$2", [a.p.tenantId, imported.rows[0]!.workOrderId]))[0].job_id as string;
    // Control first: the job's own team supervisor reads the contact through the controlled read routine.
    expect(await parties.readResident(await session(a, sup), jobId)).toMatchObject({ version: "contractor-resident-read.v1", jobId, resident: canary });
    await untouched(async () => {
      const foreign = b.members.supervisor.member, team = a.otherSupervisor.member;
      await sameAsUnknown("another company", "NOT_FOUND", async () => parties.readResident(await session(b, foreign), jobId), async () => parties.readResident(await session(b, foreign), randomUUID()));
      await sameAsUnknown("another team", "NOT_FOUND", async () => parties.readResident(await session(a, team), jobId), async () => parties.readResident(await session(a, team), randomUUID()));
      // Company B's member presented as a member of company A: refused before any read.
      expect(await code(parties.readResident({ ...(await session(b, foreign)), tenantId: a.p.tenantId }, jobId)), "forged tenant").toBe("NOT_FOUND");
    });
  }, 120_000);

  it("C5-G6 billing read (and download, which reads through it): another company's finance session gets the unknown-job answer and writes nothing", async () => {
    const fa = await billingWorld(c), fb = await billingWorld(c);
    await fa.exported();
    // Control first: company A's finance session reads its own job's exports.
    expect((await fa.repo.read(fa.ctx, fa.session, fa.s.jobId)).exports.length).toBeGreaterThan(0);
    const before = [await written(fa.w), await written(fb.w)];
    const [real, absent] = [await code(fb.repo.read(fb.ctx, fb.session, fa.s.jobId)), await code(fb.repo.read(fb.ctx, fb.session, randomUUID()))];
    expect(real, "another company").not.toBe("ok");
    expect(real, "another company: real job answers like an unknown job").toBe(absent);
    // Company B's session presented with company A's job and tenant context: refused.
    expect(await code(fb.repo.read(fa.ctx, fb.session, fa.s.jobId)), "forged context").not.toBe("ok");
    expect([await written(fa.w), await written(fb.w)]).toEqual(before);
  }, 180_000);

  it("C5-G6 billing actions (export, import, approve-delivery, advance-delivery): another company's finance session gets the unknown-job answer and writes nothing", async () => {
    const fa = await billingWorld(c), fb = await billingWorld(c), batch = await fa.exported();
    const view = await fa.repo.read(fa.ctx, fa.session, fa.s.jobId);
    const approve = () => ({ version: "billing-approve-delivery.v1", commandId: randomUUID(), batchId: batch.batchId, channel: "fake_sftp",
      destination: "fictional.invalid", contentHash: view.exports[0]!.jsonHash, expiresAt: new Date(Date.now() + 3600000).toISOString() });
    // Control: company A's own finance session approves a delivery of its own export.
    const { outboxActionId } = await fa.repo.approveDelivery(fa.ctx, fa.session, fa.s.jobId, approve());
    const delivery = new ContractorBillingDelivery(c.runtime, new Map()), invoiced = fa.event("invoiced");
    const actions: Record<string, (job: string) => Promise<unknown>> = {
      export: job => fb.repo.finalise(fb.ctx, fb.session, job, fa.exportInput()),
      import: job => fb.repo.import(fb.ctx, fb.session, job, fa.importInput([invoiced])),
      "approve-delivery": job => fb.repo.approveDelivery(fb.ctx, fb.session, job, approve()),
      "advance-delivery execute": job => delivery.execute(fb.ctx, fb.session, job, outboxActionId),
      "advance-delivery reconcile": job => delivery.reconcile(fb.ctx, fb.session, job, outboxActionId),
    };
    for (const [name, act] of Object.entries(actions)) {
      const before = [await written(fa.w), await written(fb.w)];
      const [real, absent] = [await code(act(fa.s.jobId)), await code(act(randomUUID()))];
      expect(real, name).not.toBe("ok");
      expect(real, `${name}: real job answers like an unknown job`).toBe(absent);
      expect([await written(fa.w), await written(fb.w)], name).toEqual(before);
    }
  }, 240_000);

  it("C5-G7 request evidence and pricing basis reads: another company's and another branch's surveyor get the unknown-extra answer", async () => {
    const s = await quoted(27000), surveyor = a.members.surveyor.member;
    const query = (version: string, extraId = s.extraId) => ({ version, jobId: s.jobId, extraId });
    const reads = {
      evidence: async (w: ChainWorld, m: AuthenticatedMembership, extraId?: string) => repo().requestEvidence(await as(w, m), m, query("extra-request-evidence-query.v1", extraId)),
      basis: async (w: ChainWorld, m: AuthenticatedMembership, extraId?: string) => repo().pricingBasis(await as(w, m), m, query("extra-pricing-basis-query.v1", extraId)),
    };
    // These reads check the caller's branch grant first, so every outsider gets PERMISSION_DENIED, the same for a real and an unknown extra.
    for (const [name, read] of Object.entries(reads)) {
      expect(await code(read(a, surveyor)), `${name} control`).toBe("ok");
      await untouched(async () => {
        const foreign = b.members.surveyor.member, branch = a.otherSurveyor.member;
        await sameAsUnknown(`${name}: another company`, "PERMISSION_DENIED", () => read(b, foreign), () => read(b, foreign, randomUUID()));
        await sameAsUnknown(`${name}: another branch`, "PERMISSION_DENIED", () => read(a, branch), () => read(a, branch, randomUUID()));
      });
    }
  }, 120_000);
});

// H3-7.4 (docs/planning/enterprise-r1-h3-acceptance-v1.md): Alex, a read-only member of Northgate's OTHER branch, and Southbank (another company)
// read Harbour's job through the job reads a read-only member has (assignments and site visits, job.read). Each gets exactly the answer a job
// that does not exist gets; a read-only member of the job's own branch reads it (the control). Reads only, so nothing is written either side.
describe("H3-7.4 other branch and other company get the absent-job answer on job reads", () => {
  it("Alex (read-only, other branch) and Southbank's reader answer Harbour's job like an unknown job; the job's own branch reads it", async () => {
    const scheduling = new JobSchedulingRepository(c.runtime), jobId = a.jobId, absent = randomUUID();
    const own = await invite(c, a, "read_only", { kind: "branch", id: a.demo.branchId });
    const alex = await invite(c, a, "read_only", { kind: "branch", id: a.otherDemo.branchId });
    const ownReader = await session(a, own.member);
    expect((await scheduling.assignments(ownReader, jobId)).team).toMatchObject({ id: a.demo.teamId });
    expect(await code(scheduling.siteVisits(ownReader, jobId))).toBe("ok");
    await untouched(async () => {
      for (const [label, reader] of [["Alex, other branch", await session(a, alex.member)], ["Southbank, other company", await session(b, b.members.read_only.member)]] as const) {
        await sameAsUnknown(`${label}: assignments`, "NOT_FOUND", () => scheduling.assignments(reader, jobId), () => scheduling.assignments(reader, absent));
        await sameAsUnknown(`${label}: site visits`, "NOT_FOUND", () => scheduling.siteVisits(reader, jobId), () => scheduling.siteVisits(reader, absent));
      }
    });
    // Alex still reads the job of the branch Alex belongs to, so the refusal above is scope, not a broken reader.
    const alexJob = (await c.admin.query("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND client_id=$2", [a.p.tenantId, a.otherDemo.clientId])).rows[0]!.job_id as string;
    expect(await code(scheduling.assignments(await session(a, alex.member), alexJob))).toBe("ok");
  });
});
