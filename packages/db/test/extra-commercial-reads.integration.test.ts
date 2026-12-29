import { fixturePrice, fixtureRevise } from "./extra-price-v2-fixtures.js";
// EP-CC-R1: real PostgreSQL. Made-up data only (Gate G1 closed).
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { claimExportCanonicalJson } from "@jobguard/core";
import { sha256Hex, ExtraApprovalRepository, ExtraCommercialReadRepository, ExtraRepository, SiteExtraRepository, verifiedTenantContextFromMembership, type AuthenticatedMembership } from "../src/index.js";
import { testActorContext } from "./tenant-context-test-utils.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { world as billingWorld } from "./contractor-billing-fixtures.js";
import { cluster, chainWorld, submitted, approveInput, emailOf, newToken, newJob, raiseOn, command, reviseRules, type Cluster, type ChainWorld } from "./extra-approval-chain-fixtures.js";

let c: Cluster, identity: Pool;
beforeAll(async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  c = await cluster();
  await c.admin.query("ALTER ROLE jobguard_identity LOGIN PASSWORD 'synthetic'");
  identity = new Pool({ ...c.config, database: c.admin.options.database, user: "jobguard_identity", max: 2 });
}, 240_000);
afterAll(async () => { await identity?.end(); await c?.close(); vi.unstubAllEnvs(); });

const reads = () => new ExtraCommercialReadRepository(c.runtime);
const approvals = () => new ExtraApprovalRepository(c.runtime);
async function session(member: AuthenticatedMembership) {
  const id = randomUUID();
  await c.admin.query(`INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
    SELECT $1,$2,$3,$4,$5,r.t,r.t+interval '7 days' FROM (SELECT clock_timestamp() t) r`, [id, member.tenantId, member.membershipId, member.identityUserId, digestOf(id)]);
  return { id, ctx: verifiedTenantContextFromMembership(member, { kind: "contractor_practice", credential: id }) };
}
type S = Awaited<ReturnType<typeof session>>;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code);
const act = async (w: ChainWorld, m: AuthenticatedMembership) => testActorContext(c.admin, await w.ctx, m);
const all = (s: S, jobId: string, extraId: string, options: { clientContractId?: string } = {}) => ({
  entitlement: () => reads().entitlementContext(s.ctx, s.id, jobId, extraId, options),
  asked: () => reads().askedAgainstApproved(s.ctx, s.id, jobId, extraId, options),
  claim: () => reads().claimRecord(s.ctx, s.id, jobId, extraId, options),
  export: () => reads().claimExport(s.ctx, s.id, jobId, extraId, options),
  list: (q: Record<string, unknown> = {}) => reads().workList(s.ctx, s.id, { version: "extra-work-list-query.v1", ...q }),
  search: (q: Record<string, unknown> = {}) => reads().claimSearch(s.ctx, s.id, { version: "extra-claim-search-query.v1", ...q }),
});
const itemOf = async (s: S, extraId: string, q: Record<string, unknown> = {}) => (await all(s, "", "").list(q)).items.find(i => i.extraId === extraId);

describe("acceptance families 1-3 on stored rows", () => {
  let w: ChainWorld, sup: S, sur: S, cm: S, fin: S;
  beforeAll(async () => {
    w = await chainWorld(c);
    [sup, sur, cm, fin] = await Promise.all([w.members.supervisor, w.members.surveyor, w.members.commercial_manager, w.members.finance].map(a => session(a.member)));
  }, 240_000);

  it("family 3: £500 rejected as price_too_high, revised to £300 and approved, reads both figures and the rejection reason", async () => {
    const s = await submitted(c, w, 50000);
    expect((await itemOf(sup, s.extraId))).toMatchObject({ state: "waiting_for_contractor_approval", ownerRoles: ["supervisor"], nextAction: "approve_or_reject", approvedNetPence: null, onClientOrder: false });
    await approvals().rejectExtra(await act(w, w.members.supervisor.member), w.members.supervisor.member, { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "price_too_high" });
    expect((await itemOf(sur, s.extraId))).toMatchObject({ state: "rejected", ownerRoles: ["surveyor"], nextAction: "revise", approvedNetPence: null });
    const revised = await fixtureRevise(c, approvals(), await act(w, w.members.surveyor.member), w.members.surveyor.member, { commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, netPence: 30000 });
    // DB-B1: a price still waiting is never shown as an approved amount.
    expect((await itemOf(fin, s.extraId))?.approvedNetPence).toBeNull();
    const pending = await all(sur, s.jobId, s.extraId).asked();
    expect(pending).toMatchObject({ firstRequestedNetPence: 50000, pendingNetPence: 30000, approvedNetPence: null, differencePence: null });
    await approvals().approveExtraStep(await act(w, w.members.supervisor.member), w.members.supervisor.member,
      approveInput({ jobId: s.jobId, requestId: revised.requestId as string, hash: revised.revisionHash as string, net: 30000 }, 0));
    const asked = await all(cm, s.jobId, s.extraId).asked();
    expect(asked.revisions.map(r => [r.requestRevision, r.netPence, r.status, r.outcome?.reasonCode ?? null])).toEqual([[1, 50000, "rejected", "price_too_high"], [2, 30000, "approved", null]]);
    expect(asked).toMatchObject({ firstRequestedNetPence: 50000, pendingNetPence: null, approvedNetPence: 30000, differencePence: -20000 });
    // The revision's own reason and the rejection it answers are CC-S1's rows: explicit, never inferred.
    for (const r of asked.revisions) expect([r.revisionReason, r.answersRequest]).toEqual([{ status: "not_recorded", source: "CC-S1" }, { status: "not_recorded", source: "CC-S1" }]);
    expect(asked.revisions[0]!.steps).toEqual([]);
    expect(asked.revisions[1]!.steps).toMatchObject([{ stepIndex: 0, role: "supervisor", actorKind: "member", approvedNetPence: 30000 }]);
    // DB-B1: every work-list role reads the approved £300, not the £500 first asked.
    for (const reader of [sup, sur, cm, fin])
      expect((await itemOf(reader, s.extraId))).toMatchObject({ state: "approved_not_exported", ownerRoles: ["finance"], nextAction: "export", approvedNetPence: 30000, onClientOrder: false });
    const claim = await all(cm, s.jobId, s.extraId).claim();
    const kinds = claim.history.map(h => h.kind);
    expect(kinds.indexOf("raised")).toBeLessThan(kinds.indexOf("request_opened"));
    expect(claim.history.filter(h => h.kind === "outcome").map(h => h.detail)).toEqual([
      { kind: "rejected", reasonCode: "price_too_high", actorKind: "member" }, { kind: "approved", reasonCode: null, actorKind: "member" }]);
    expect([...claim.history].sort((a, b) => a.at.localeCompare(b.at))).toEqual(claim.history);
    expect(claim.fees).toEqual({ status: "not_disclosed_to_role" });
    expect(claim.billing).toMatchObject({ exportLine: null, invoiceLines: [], realConnection: { status: "not_recorded", source: "D5" } });
  });

  it("family 2: an unknown rate stays unpriced, then reads its manual price with its quoted basis (v2)", async () => {
    const jobId = await newJob(c, w), extraId = await raiseOn(c, w, jobId);
    expect(await itemOf(sur, extraId)).toMatchObject({ state: "waiting_for_pricing", rateCode: null, nextAction: "price" });
    const ctx0 = await all(sur, jobId, extraId).entitlement();
    // CC-S2c: a free-text capture reads its capture-only flags; no binding, no decision, no request yet, and the fixture contract has no inclusion rule.
    expect(ctx0).toMatchObject({ extra: { rateCode: null }, rateItem: null, currentBinding: null, claimed: { status: "not_recorded", source: "CC-S1" },
      flags: expect.arrayContaining(["no_rate_code"]), decision: { bindingId: null, latestDecisionNumber: 0, validDecision: null, staleDecision: false, inheritedOutcome: null, needsReprice: false, blocked: false },
      inclusionRule: { recorded: false, ratesIncludeAncillaries: "unknown", clause: null }, requestEvidence: null, orderRevisionCurrent: true });
    expect(ctx0.originOrder.lines.length).toBeGreaterThan(0);
    // Submitted unpriced: still waiting for pricing, and the asked figure is unknown, never zero.
    await approvals().submitExtra(await act(w, w.members.supervisor.member), w.members.supervisor.member, { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId });
    expect(await itemOf(sur, extraId)).toMatchObject({ state: "waiting_for_pricing" });
    expect(await all(sur, jobId, extraId).asked()).toMatchObject({ firstRequestedNetPence: null, latestUnpricedPending: true, approvedNetPence: null, differencePence: null,
      revisions: [{ requestRevision: 1, netPence: null, priced: false, status: "pending", basis: null }] });
    // v1 amounts are refused since 0784, so this prices with a v2 quoted basis. The R1 read names only ENT-3c server_sor bases, so a v2 quoted
    // basis still reads "basis_not_recorded" here (logged as a LATER item for the R1 read).
    await fixturePrice(c, approvals(), await act(w, w.members.surveyor.member), w.members.surveyor.member, { commandId: randomUUID(), jobId, extraId, netPence: 12345 });
    const asked = await all(sur, jobId, extraId).asked();
    expect(asked.revisions.map(r => [r.netPence, r.status, r.basis])).toEqual([[null, "superseded", null], [12345, "pending", { kind: "surveyor_quoted", method: "quotation", recordedAt: expect.any(String) }]]);
    expect(asked).toMatchObject({ firstRequestedNetPence: 12345, pendingNetPence: 12345 });
    expect((await all(sur, jobId, extraId).entitlement()).currentBinding).toMatchObject({ sourceKind: "ordinary", netPence: 12345, basis: { kind: "surveyor_quoted", method: "quotation" } });
  });

  it("family 1 needs CC-S2 for the hold; today the context shows order lines against the claimed rate-code extra and its recorded basis", async () => {
    const jobId = await newJob(c, w);
    const priced = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await act(w, w.members.supervisor.member), w.members.supervisor.member,
      { commandId: randomUUID(), jobId, sorCode: "CLEAR-GUTTER", quantity: "100", note: "Fictional R1 SoR" });
    const ctx = await all(sur, jobId, priced.variationId).entitlement();
    expect(ctx.claimed).toMatchObject({ rateCode: "CLEAR-GUTTER", claimedQuantity: "100" });
    expect(ctx.rateItem).toMatchObject({ code: "CLEAR-GUTTER" });
    expect(ctx.contract.clientContractId).toBe(w.demo.contractId);
    // CC-S2c: the fixture contract has no inclusion rule, so it reads unknown and the ordered work raises ancillary_rule (0787).
    expect(ctx.flags).toEqual(["ancillary_rule"]);
    // A capture-time price has no approval binding yet: a decision needs one (xa_decide_entitlement), so the work list offers submit, which binds the
    // price and opens the request with its rule step held (0787).
    expect(ctx.decision).toMatchObject({ bindingId: null, latestDecisionNumber: 0, validDecision: null, needsReprice: false, blocked: false });
    // CC-R1b: the bound rate list's includes text for the claimed code and version (0785), never another code's.
    expect(ctx.rateIncludes).toEqual({ recorded: false });
    const includes = async (code: string, text: string) => c.admin.query(`INSERT INTO app.sor_item_includes(tenant_id,version_id,code,includes_text,includes_sha256)
      VALUES($1,$2,$3,$4,encode(public.digest(convert_to($4,'UTF8'),'sha256'),'hex'))`, [w.p.tenantId, w.demo.sorVersionId, code, text]);
    await includes("FIT-LOCK", "Fictional: another code's wording");
    expect((await all(sur, jobId, priced.variationId).entitlement()).rateIncludes).toEqual({ recorded: false });
    await includes("CLEAR-GUTTER", "Fictional: includes clearing downpipes");
    expect((await all(sur, jobId, priced.variationId).entitlement()).rateIncludes).toEqual({ recorded: true, text: "Fictional: includes clearing downpipes" });
    expect(await itemOf(sup, priced.variationId)).toMatchObject({ state: "priced_not_submitted", rateCode: "CLEAR-GUTTER", nextAction: "submit" });
    await approvals().submitExtra(await act(w, w.members.supervisor.member), w.members.supervisor.member, { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId: priced.variationId });
    expect((await all(sur, jobId, priced.variationId).asked()).revisions[0]!.basis).toMatchObject({ kind: "server_sor" });
    // Filters: order reference, rate code, client contract, team and date range.
    const item = (await itemOf(sup, priced.variationId))!;
    for (const q of [{ orderReference: item.orderReference }, { rateCode: "CLEAR-GUTTER" }, { clientContractId: w.demo.contractId }, { teamId: w.demo.teamId },
      { raisedFrom: item.raisedAt, raisedTo: item.raisedAt }, { states: [item.state] }]) expect(await itemOf(sup, priced.variationId, q), JSON.stringify(q)).toBeDefined();
    for (const q of [{ orderReference: "WO-NONE" }, { rateCode: "NO-CODE" }, { clientContractId: randomUUID() }, { teamId: randomUUID() },
      { raisedFrom: new Date(Date.now() + 86_400_000).toISOString() }, { states: ["part_paid"] }]) expect(await itemOf(sup, priced.variationId, q), JSON.stringify(q)).toBeUndefined();
  });

  it("claimed: an SOR capture re-priced by a surveyor quote reads not_recorded, not the old capture's figures", async () => {
    const jobId = await newJob(c, w), sv = w.members.supervisor.member;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await act(w, sv), sv, { commandId: randomUUID(), jobId, sorCode: "CLEAR-GUTTER", quantity: "4", note: "Fictional R1 SoR" });
    const r = await approvals().submitExtra(await act(w, sv), sv, { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId: x.variationId });
    expect((await all(sur, jobId, x.variationId).entitlement()).claimed).toMatchObject({ rateCode: "CLEAR-GUTTER", claimedQuantity: "4" });
    const s = { jobId, extraId: x.variationId, requestId: String(r.requestId), hash: String(r.revisionHash), net: Number(r.netPence) };
    await approvals().rejectExtra(await act(w, w.supervisor2.member), w.supervisor2.member, { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "price_too_high" });
    await fixtureRevise(c, approvals(), await act(w, w.members.surveyor.member), w.members.surveyor.member, { commandId: randomUUID(), jobId, extraId: x.variationId, netPence: 31000 });
    const ctx = await all(sur, jobId, x.variationId).entitlement();
    expect(ctx.currentBinding).toMatchObject({ netPence: 31000, basis: { kind: "surveyor_quoted" } });
    expect(ctx.claimed).toEqual({ status: "not_recorded", source: "CC-S1" });
  });

  it("claimed: an SOR capture re-priced by a v2 rate-code revision reads the revision's figures, not the capture's", async () => {
    const jobId = await newJob(c, w), sv = w.members.supervisor.member;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await act(w, sv), sv, { commandId: randomUUID(), jobId, sorCode: "CLEAR-GUTTER", quantity: "4", note: "Fictional R1 SoR" });
    const r = await approvals().submitExtra(await act(w, sv), sv, { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId: x.variationId });
    const s = { jobId, extraId: x.variationId, requestId: String(r.requestId), hash: String(r.revisionHash), net: Number(r.netPence) };
    await approvals().rejectExtra(await act(w, w.supervisor2.member), w.supervisor2.member, { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "price_too_high" });
    await approvals().reviseExtra(await act(w, w.members.surveyor.member), w.members.surveyor.member, { version: "revise-extra.v2", commandId: randomUUID(), jobId, extraId: x.variationId,
      basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "3" }, reason: "response_to_rejection", answersRequestId: s.requestId });
    const ctx = await all(sur, jobId, x.variationId).entitlement();
    const basis = (await c.admin.query(`SELECT coverage,unit,instructed_quantity,claimed_quantity,priced_quantity,adjustment_numerator::text n,adjustment_denominator::text d,net_pence
      FROM app.extra_pricing_basis WHERE tenant_id=$1 AND binding_id=$2 AND basis_version='extra-pricing-basis.v2'`, [w.p.tenantId, ctx.currentBinding!.bindingId])).rows[0]!;
    expect(ctx.claimed).toEqual({ coverage: basis.coverage, rateCode: "CLEAR-GUTTER", unit: basis.unit, instructedQuantity: basis.instructed_quantity ?? null,
      claimedQuantity: "3", pricedQuantity: basis.priced_quantity, adjustment: { numerator: basis.n, denominator: basis.d }, netPence: Number(basis.net_pence) });
    expect(Number(basis.net_pence)).toBe(ctx.currentBinding!.netPence);
  });

  it("CC-R1b: a free-text extra priced against a selected rate code reads that code's rate item and includes text (v2 basis)", async () => {
    const jobId = await newJob(c, w), extraId = await raiseOn(c, w, jobId);
    await c.admin.query(`INSERT INTO app.sor_item_includes(tenant_id,version_id,code,includes_text,includes_sha256)
      VALUES($1,$2,'CLEAR-GUTTER',$3,encode(public.digest(convert_to($3,'UTF8'),'sha256'),'hex')) ON CONFLICT DO NOTHING`, [w.p.tenantId, w.demo.sorVersionId, "Fictional: includes clearing downpipes"]);
    const text = (await c.admin.query<{ includes_text: string }>(`SELECT includes_text FROM app.sor_item_includes WHERE tenant_id=$1 AND version_id=$2 AND code='CLEAR-GUTTER'`,
      [w.p.tenantId, w.demo.sorVersionId])).rows[0]!.includes_text;
    expect((await all(sur, jobId, extraId).entitlement())).toMatchObject({ extra: { rateCode: null }, rateItem: null, rateIncludes: null });
    const listed = all(sur, "", "");
    expect(await itemOf(sur, extraId)).toMatchObject({ rateCode: null });
    expect(await itemOf(sur, extraId, { rateCode: "CLEAR-GUTTER" })).toBeUndefined();
    await approvals().priceExtra(await act(w, w.members.surveyor.member), w.members.surveyor.member,
      { version: "price-extra.v2", commandId: randomUUID(), jobId, extraId, basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "2" } });
    const ctx = await all(sur, jobId, extraId).entitlement();
    expect(ctx).toMatchObject({ extra: { rateCode: null }, rateItem: { code: "CLEAR-GUTTER" }, rateIncludes: { recorded: true, text },
      currentBinding: { basis: { kind: "server_sor" } } });
    // The claimed figures describe the same price as the rate item: the v2 basis quantity and amount, not not_recorded.
    expect(ctx.claimed).toMatchObject({ rateCode: "CLEAR-GUTTER", claimedQuantity: "2", pricedQuantity: "2", netPence: ctx.currentBinding!.netPence });
    // The work list and claim search report and filter by the code the extra is priced against, not only the captured one.
    expect(await itemOf(sur, extraId)).toMatchObject({ rateCode: "CLEAR-GUTTER" });
    expect(await itemOf(sur, extraId, { rateCode: "CLEAR-GUTTER" })).toBeDefined();
    const found = (await listed.search({ rateCode: "CLEAR-GUTTER" })).items.find(i => i.extraId === extraId);
    expect(found).toMatchObject({ rateCode: "CLEAR-GUTTER", open: true });
  });

  it("client step: the work list owner is the client approver, and pending stays apart from approved", async () => {
    const s = await submitted(c, w, 150000);
    await approvals().approveExtraStep(await act(w, w.members.supervisor.member), w.members.supervisor.member, approveInput(s, 0));
    expect(await itemOf(sup, s.extraId)).toMatchObject({ state: "waiting_for_contractor_approval" });
    await approvals().approveExtraStep(await act(w, w.supervisor2.member), w.supervisor2.member, approveInput(s, 1));
    expect(await itemOf(cm, s.extraId)).toMatchObject({ state: "waiting_for_client_approval", ownerRoles: ["client_approver"], nextAction: "client_approve_or_reject" });
    expect(await all(cm, s.jobId, s.extraId).asked()).toMatchObject({ pendingNetPence: 150000, approvedNetPence: null });
  });
});

describe("claim search (F5): every extra, open or closed, newest first", () => {
  it("finds a withdrawn extra the work list no longer shows, filters by status and order, and limits with truncated", async () => {
    const w = await chainWorld(c), sur = await session(w.members.surveyor.member), fin = await session(w.members.finance.member);
    const open = await submitted(c, w, 40000), gone = await submitted(c, w, 41000);
    await approvals().withdrawExtra(await act(w, w.members.supervisor.member), w.members.supervisor.member,
      { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: gone.jobId, extraId: gone.extraId, requestId: gone.requestId, reasonCode: "not_done" });
    const r = all(sur, "", "");
    expect((await r.list()).items.some(i => i.extraId === gone.extraId)).toBe(false);
    const found = await r.search();
    expect(found).toMatchObject({ version: "extra-claim-search.v1", environment: "synthetic_demo", truncated: false });
    const mine = found.items.filter(i => [open.extraId, gone.extraId].includes(i.extraId));
    expect(mine.map(i => i.extraId)).toEqual([gone.extraId, open.extraId]);
    expect(mine[0]).toMatchObject({ jobId: gone.jobId, open: false, closedReason: "withdrawn" });
    expect(mine[0]).not.toHaveProperty("state");
    expect(mine[1]).toMatchObject({ jobId: open.jobId, open: true, state: "waiting_for_contractor_approval", nextAction: "approve_or_reject" });
    const ids = async (q: Record<string, unknown>) => (await r.search(q)).items.map(i => i.extraId);
    expect(await ids({ status: "open" })).toContain(open.extraId);
    expect(await ids({ status: "open" })).not.toContain(gone.extraId);
    expect(await ids({ status: "closed" })).toEqual([gone.extraId]);
    const order = mine[1]!.orderReference;
    expect(await ids({ orderReference: order })).toEqual([open.extraId]);
    const all1 = await r.search({ limit: 1 });
    expect(all1.items).toHaveLength(1);
    expect(all1.truncated).toBe(true);
    expect(all1.items[0]!.extraId).toBe(found.items[0]!.extraId);
    // Finance reads claim records, so it can search them too; the result is the same scope.
    expect((await all(fin, "", "").search()).items.map(i => i.extraId)).toEqual(found.items.map(i => i.extraId));
  });

  it("row 30: one extra with an impossible snapshot is named as unreadable; every other extra still lists and searches", async () => {
    const w = await chainWorld(c), sur = await session(w.members.surveyor.member);
    const good = await submitted(c, w, 40000), bad = await submitted(c, w, 41000);
    // Test-only corruption, triggers off in one admin transaction: the bad extra loses its events, so no lifecycle can be derived.
    const admin = await c.admin.connect();
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role=replica");
      expect((await admin.query("DELETE FROM app.extra_event WHERE variation_id=$1", [bad.extraId])).rowCount).toBeGreaterThan(0);
      await admin.query("COMMIT");
    } finally { admin.release(); }
    const r = all(sur, "", "");
    const list = await r.list();
    expect(list.items.some(i => i.extraId === good.extraId)).toBe(true);
    expect(list.items.some(i => i.extraId === bad.extraId)).toBe(false);
    expect(list.unreadable).toEqual([{ jobId: bad.jobId, extraId: bad.extraId, error: "INCONSISTENT_WORK_INPUT" }]);
    const found = await r.search();
    expect(found.items.some(i => i.extraId === good.extraId)).toBe(true);
    expect(found.unreadable).toEqual([{ jobId: bad.jobId, extraId: bad.extraId, error: "INCONSISTENT_WORK_INPUT" }]);
    // The search limit bounds unreadable too, and an overflowing unreadable list reports truncated.
    const bad2 = await submitted(c, w, 42000);
    const admin2 = await c.admin.connect();
    try {
      await admin2.query("BEGIN");
      await admin2.query("SET LOCAL session_replication_role=replica");
      await admin2.query("DELETE FROM app.extra_event WHERE variation_id=$1", [bad2.extraId]);
      await admin2.query("COMMIT");
    } finally { admin2.release(); }
    const one = await r.search({ limit: 1 });
    expect(one.items).toHaveLength(1);
    expect(one.unreadable).toHaveLength(1);
    expect(one.truncated).toBe(true);
    expect((await r.search()).unreadable.map(u => u.extraId).sort()).toEqual([bad.extraId, bad2.extraId].sort());
    // A filter that leaves the bad extra out leaves it out of unreadable too.
    expect((await r.search({ orderReference: (found.items.find(i => i.extraId === good.extraId)!).orderReference })).unreadable).toEqual([]);
  });
});

describe("DB-B1: the approved amount on work-list items", () => {
  it("is what the billing file would take, to the penny, and work the client put on an order is marked so totals leave it out", async () => {
    const billed = await billingWorld(c, 12345), biller = { id: billed.session, ctx: billed.ctx };
    expect(await itemOf(biller, billed.s.extraId)).toMatchObject({ state: "approved_not_exported", approvedNetPence: 12345, onClientOrder: false });
    const batch = await billed.exported();
    const file = (await billed.repo.read(billed.ctx, billed.session, billed.s.jobId)).exports.find(e => e.id === batch.batchId)!.artifact;
    expect(file.lines.map(l => [l.extraId, l.approvedNet.pence])).toEqual([[billed.s.extraId, 12345]]);
    expect(await itemOf(biller, billed.s.extraId)).toMatchObject({ state: "exported_not_billed", approvedNetPence: 12345, onClientOrder: false });
    const b = await billingWorld(c, 12345), fin = { id: b.session, ctx: b.ctx };
    // Test-only row, triggers off in one admin transaction: the client later put this work on an order line.
    const admin = await c.admin.connect();
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role=replica");
      expect((await admin.query(`INSERT INTO app.extra_order_line_link(tenant_id,id,job_id,variation_id,work_order_id,revision_id,scope_item_id,command_id,actor_membership_id,server_recorded_at)
        SELECT l.tenant_id,$2,w.job_id,$1,w.id,l.revision_id,l.scope_item_id,$3,$4,clock_timestamp() FROM app.work_order w
        JOIN app.work_order_current cur ON(cur.tenant_id,cur.work_order_id)=(w.tenant_id,w.id)
        JOIN app.work_order_line l ON(l.tenant_id,l.revision_id)=(cur.tenant_id,cur.revision_id)
        WHERE w.job_id=$5 LIMIT 1`, [b.s.extraId, randomUUID(), randomUUID(), b.w.members.supervisor.member.membershipId, b.s.jobId])).rowCount).toBe(1);
      await admin.query("COMMIT");
    } finally { admin.release(); }
    expect(await itemOf(fin, b.s.extraId)).toMatchObject({ approvedNetPence: 12345, onClientOrder: true });
    // The billing file agrees: there is nothing to bill for it.
    expect(await b.exported()).toMatchObject({ batchId: null, lineCount: 0 });
  });
});

describe("credits, reversals and part payments", () => {
  it("reads part paid with the exact balance after a part payment, an extra-line credit and a payment reversal", async () => {
    const b = await billingWorld(c, 24000);
    const [sup, cm] = await Promise.all([session(b.w.members.supervisor.member), session(b.w.members.commercial_manager.member)]);
    const fin = { id: b.session, ctx: b.ctx };
    expect(await itemOf(fin, b.s.extraId)).toMatchObject({ state: "approved_not_exported", nextAction: "export", approvedNetPence: 24000 });
    const invoice = { ...await b.invoice(), sourceEventId: "invoice" };
    expect(await itemOf(fin, b.s.extraId)).toMatchObject({ state: "exported_not_billed", nextAction: "chase_billing", approvedNetPence: 24000, balance: null });
    await b.repo.import(b.ctx, b.session, b.s.jobId, b.importInput([invoice]));
    expect(await itemOf(fin, b.s.extraId)).toMatchObject({ state: "billed_not_paid", approvedNetPence: 24000, balance: { numerator: "24000", denominator: "1" } });
    const payment = b.event("paid", { sourceEventId: "payment", effectiveAt: "2026-10-03T12:00:00Z", reconciliationId: "receipt", amount: { netPence: 41667, vatPence: 8333, grossPence: 50000 } });
    const credit = b.event("credited", { sourceEventId: "credit", originalEventId: "invoice", effectiveAt: "2026-10-04T12:00:00Z", amount: { netPence: 4000, vatPence: 800, grossPence: 4800 },
      lineAdjustments: [{ externalInvoiceLineId: "extra", netPence: 4000, vatPence: 800, grossPence: 4800 }] });
    const reversal = b.event("payment_reversed", { sourceEventId: "reversal", originalEventId: "payment", reconciliationId: "reversal", effectiveAt: "2026-10-05T12:00:00Z", amount: { netPence: 20000, vatPence: 4000, grossPence: 24000 } });
    await b.repo.import(b.ctx, b.session, b.s.jobId, b.importInput([invoice, payment]));
    const partPaid = await itemOf(fin, b.s.extraId);
    expect(partPaid).toMatchObject({ state: "part_paid", nextAction: "chase_balance" });
    // A credit on another line of the same invoice (here the original order line; on a mixed invoice, another job's extra) is not
    // this extra's history.
    const otherCredit = b.event("credited", { sourceEventId: "order-credit", originalEventId: "invoice", effectiveAt: "2026-10-06T12:00:00Z", amount: { netPence: 1000, vatPence: 200, grossPence: 1200 },
      lineAdjustments: [{ externalInvoiceLineId: "order", netPence: 1000, vatPence: 200, grossPence: 1200 }] });
    await b.repo.import(b.ctx, b.session, b.s.jobId, b.importInput([invoice, payment, credit, reversal, otherCredit]));
    const claim = await all(fin, b.s.jobId, b.s.extraId).claim();
    expect(claim.billing.exportLine).toMatchObject({ approvedNetPence: 24000, requestId: b.s.requestId });
    const line = claim.billing.invoiceLines[0]!;
    expect(line).toMatchObject({ externalInvoiceLineId: "extra", billedNet: { numerator: "24000", denominator: "1" }, creditedNet: { numerator: "4000", denominator: "1" }, rejected: false });
    const toNumber = (x: { numerator: string; denominator: string }) => Number(x.numerator) / Number(x.denominator);
    expect(toNumber(line.balance)).toBeCloseTo(24000 - 4000 - toNumber(line.paidNet), 6);
    const after = await itemOf(fin, b.s.extraId);
    expect(after?.balance).toEqual(line.balance);
    // DB-B1: a credit or payment changes the balance, never what was approved.
    expect(after?.approvedNetPence).toBe(24000);
    expect(claim.billing.allocations.length).toBeGreaterThan(0);
    expect(claim.history.filter(h => h.kind === "billing_fact").map(h => h.detail.factType)).toEqual(expect.arrayContaining(["invoiced", "paid", "credited", "payment_reversed"]));
    expect(claim.history.filter(h => h.kind === "billing_fact" && h.detail.factType === "credited")).toHaveLength(1);
    const otherCreditId = (await c.admin.query<{ id: string }>(`SELECT id FROM app.billing_fact WHERE source_event_id='order-credit' AND job_id=$1`, [b.s.jobId])).rows[0]!.id;
    expect(claim.history.some(h => h.ref === otherCreditId)).toBe(false);
    // Round 3: a payment allocated only to the order line, whose observation id happens to equal this line's payment's
    // reconciliation id, and a competing invoice observation (reusing the line id "extra") with a credit against it, are not
    // this extra's history either: payments match on reconciliation id only, invoices on the exact matched fact.
    const orderOnly = b.event("paid", { sourceEventId: "receipt", reconciliationId: "order-receipt", effectiveAt: "2026-10-07T12:00:00Z",
      amount: { netPence: 1000, vatPence: 200, grossPence: 1200 }, explicit: [{ lineId: "order", gross: { numerator: "1200", denominator: "1" } }] });
    const competing = { ...invoice, sourceEventId: "invoice-2" };
    const competingCredit = b.event("credited", { sourceEventId: "credit-2", originalEventId: "invoice-2", effectiveAt: "2026-10-08T12:00:00Z", amount: { netPence: 500, vatPence: 100, grossPence: 600 },
      lineAdjustments: [{ externalInvoiceLineId: "extra", netPence: 500, vatPence: 100, grossPence: 600 }] });
    const before = (await all(fin, b.s.jobId, b.s.extraId).claim()).history.filter(h => h.kind === "billing_fact").map(h => h.ref).sort();
    await b.repo.import(b.ctx, b.session, b.s.jobId, b.importInput([invoice, payment, credit, reversal, otherCredit, orderOnly]));
    await b.repo.import(b.ctx, b.session, b.s.jobId, b.importInput([invoice, payment, credit, reversal, otherCredit, orderOnly, competing, competingCredit])).catch(() => undefined);
    const stray = (await c.admin.query<{ id: string }>(`SELECT id FROM app.billing_fact WHERE job_id=$1 AND source_event_id IN('invoice-2','credit-2') OR (job_id=$1 AND payload->>'reconciliationId'='order-receipt')`, [b.s.jobId])).rows.map(r => r.id);
    expect(stray.length).toBe(3);
    const afterClaim = await all(fin, b.s.jobId, b.s.extraId).claim();
    expect(afterClaim.history.filter(h => h.kind === "billing_fact").map(h => h.ref).sort()).toEqual(before);
    expect(afterClaim.history.some(h => stray.includes(h.ref))).toBe(false);
    expect(claim.history.some(h => h.kind === "exported")).toBe(true);
    // Fees: the retained fee reader sees the (empty) stored contributions; no other role sees fees at all.
    expect(claim.fees).toEqual({ contributions: [] });
    for (const s of [sup, cm]) expect((await all(s, b.s.jobId, b.s.extraId).claim()).fees).toEqual({ status: "not_disclosed_to_role" });
    // CC-X1: the export is exactly the claim record with a digest of it, including credits and reversals; one audit event per export.
    const exported = await all(fin, b.s.jobId, b.s.extraId).export(), fresh = await all(fin, b.s.jobId, b.s.extraId).claim();
    expect(exported.record).toEqual(fresh);
    expect(exported).toMatchObject({ version: "extra-claim-export.v1", environment: "synthetic_demo", exportedByMembershipId: b.w.members.finance.member.membershipId });
    expect(exported.sha256).toBe(sha256Hex(claimExportCanonicalJson(fresh)));
    expect(exported.record.history.filter(h => h.kind === "billing_fact").map(h => h.detail.factType)).toEqual(expect.arrayContaining(["credited", "payment_reversed"]));
    expect(exported.record.billing.realConnection).toEqual({ status: "not_recorded", source: "D5" });
    const again = await all(fin, b.s.jobId, b.s.extraId).export();
    expect(again.sha256).toBe(exported.sha256);
    const events = (await c.admin.query("SELECT actor_ref,payload FROM app.audit_event WHERE event_type='contractor.extra.claim_exported' AND subject_ref=$1 ORDER BY sequence", [b.s.extraId])).rows;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ actor_ref: `membership:${b.w.members.finance.member.membershipId}`, payload: { hashes: { record: exported.sha256 } } });
    expect(JSON.stringify(events)).not.toContain(exported.record.origin.description);
    for (const s of [sup, cm]) expect((await all(s, b.s.jobId, b.s.extraId).export()).record.fees).toEqual({ status: "not_disclosed_to_role" });
    // Finance never gets the entitlement context (it neither prices nor approves).
    expect(await code(all(fin, b.s.jobId, b.s.extraId).entitlement())).toBe("PERMISSION_DENIED");
  }, 240_000);

  it("compares billing times at the database's microsecond precision, not a millisecond Date", async () => {
    const b = await billingWorld(c, 24000), fin = { id: b.session, ctx: b.ctx }, jobId = b.s.jobId;
    const invoice = { ...await b.invoice(), sourceEventId: "invoice" };
    const payment = b.event("paid", { sourceEventId: "payment", effectiveAt: "2026-10-03T12:00:00Z", reconciliationId: "receipt", amount: { netPence: 124000, vatPence: 24800, grossPence: 148800 } });
    await b.repo.import(b.ctx, b.session, jobId, b.importInput([invoice, payment]));
    const paid = (await c.admin.query<{ id: string }>(`SELECT id FROM app.billing_fact WHERE job_id=$1 AND source_event_id='payment'`, [jobId])).rows[0]!.id;
    const refs = async () => (await all(fin, jobId, b.s.extraId).claim()).history.filter(h => h.kind === "billing_fact").map(h => h.ref);
    expect(await refs()).toContain(paid);
    // Within one millisecond: every allocation run 100 µs into it, the payment observation 900 µs into it, so after every run. No run
    // can have accepted a payment recorded after it; a millisecond comparison would call them equal and show the payment as allocated.
    const ms = (await c.admin.query<{ t: Date }>(`SELECT date_trunc('milliseconds',max(server_recorded_at)) t FROM app.billing_allocation_run WHERE job_id=$1`, [jobId])).rows[0]!.t;
    // The rows are immutable to every role; the fixture moves their times with triggers off, in one admin transaction.
    const admin = await c.admin.connect();
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role=replica");
      await admin.query(`UPDATE app.billing_allocation_run SET server_recorded_at=$2::timestamptz+interval '100 microseconds' WHERE job_id=$1`, [jobId, ms]);
      await admin.query(`UPDATE app.billing_fact SET server_recorded_at=$2::timestamptz+interval '900 microseconds' WHERE id=$1`, [paid, ms]);
      await admin.query("COMMIT");
    } finally { admin.release(); }
    expect(await refs()).not.toContain(paid);
  }, 240_000);

  it("round 4: a competing invoice observation for a second extra lends it none of the first extra's amounts, and a held payment observation stays out of history", async () => {
    const b = await billingWorld(c, 24000), fin = { id: b.session, ctx: b.ctx }, jobId = b.s.jobId;
    const invoice = { ...await b.invoice(), sourceEventId: "invoice" };
    const payment = b.event("paid", { sourceEventId: "payment", effectiveAt: "2026-10-03T12:00:00Z", reconciliationId: "receipt", amount: { netPence: 124000, vatPence: 24800, grossPence: 148800 } });
    await b.repo.import(b.ctx, b.session, jobId, b.importInput([invoice, payment]));
    const first = (await all(fin, jobId, b.s.extraId).claim()).billing.invoiceLines;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ billedNet: { numerator: "24000", denominator: "1" } });
    // A second extra on the same job, approved and exported on its own line.
    const surveyor = b.w.members.surveyor.member, supervisor = b.w.members.supervisor.member;
    const extra2 = await raiseOn(c, b.w, jobId);
    await fixturePrice(c, approvals(), await act(b.w, surveyor), surveyor, { commandId: randomUUID(), jobId, extraId: extra2, netPence: 5000 });
    const sub = await approvals().submitExtra(await act(b.w, supervisor), supervisor, { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId: extra2 });
    await approvals().approveExtraStep(await act(b.w, supervisor), supervisor, approveInput({ jobId, requestId: String(sub.requestId), hash: String(sub.revisionHash), net: 5000 }, 0));
    const batch2 = await b.exported();
    const line2 = (await b.repo.read(b.ctx, b.session, jobId)).exports.find(e => e.id === batch2.batchId)!.artifact.lines[0]!;
    expect(line2.extraId).toBe(extra2);
    const match2 = { exportLineId: line2.exportLineId, jobId: line2.jobId, extraId: line2.extraId, scopeItemId: line2.scopeItemId, revisionId: line2.revisionId, revisionHash: line2.revisionHash };
    // A competing observation of the same invoice reuses the line id "extra" for the second extra; a later payment observation
    // reuses the first payment's reconciliation id with different money. The importer holds both.
    const competing = b.event("invoiced", { sourceEventId: "invoice-2", amount: { netPence: 105000, vatPence: 21000, grossPence: 126000 }, composition: { declared: { netPence: 105000, vatPence: 21000, grossPence: 126000 },
      lines: [{ externalInvoiceLineId: "order", kind: "original_order", existedAt: "2026-10-01T00:00:00Z", netPence: 100000, vatPence: 20000, grossPence: 120000, match: null },
        { externalInvoiceLineId: "extra", kind: "extra", existedAt: "2026-10-01T00:00:00Z", netPence: 5000, vatPence: 1000, grossPence: 6000, match: match2 }] } });
    const dup = b.event("paid", { sourceEventId: "payment-dup", effectiveAt: "2026-10-04T12:00:00Z", reconciliationId: "receipt", amount: { netPence: 1000, vatPence: 200, grossPence: 1200 } });
    await b.repo.import(b.ctx, b.session, jobId, b.importInput([invoice, payment, competing, dup])).catch(() => undefined);
    const ids = Object.fromEntries((await c.admin.query<{ id: string; source_event_id: string; match_valid: boolean }>(
      `SELECT id,source_event_id,match_valid FROM app.billing_fact WHERE job_id=$1`, [jobId])).rows.map(r => [r.source_event_id, r]));
    expect(ids["invoice-2"]?.match_valid).toBe(true);
    expect(ids["payment-dup"]).toBeDefined();
    // The second extra reads no projected amounts; the first keeps its own.
    const secondClaim = (await all(fin, jobId, extra2).claim()).billing;
    expect(secondClaim.invoiceLines).toEqual([]);
    expect(secondClaim.allocations).toEqual([]);
    const firstAllocations = (await all(fin, jobId, b.s.extraId).claim()).billing.allocations;
    expect(firstAllocations.filter(a => a.current).map(a => a.sourceRef)).toEqual(["receipt"]);
    // (A later carry-forward run holds the same amounts under a new run id.)
    const strip = (lines: typeof first) => lines.map(({ runId: _, ...rest }) => rest);
    expect(strip((await all(fin, jobId, b.s.extraId).claim()).billing.invoiceLines)).toEqual(strip(first));
    // The held payment observation is not in the first extra's history; the accepted one still is.
    const refs = (await all(fin, jobId, b.s.extraId).claim()).history.filter(h => h.kind === "billing_fact").map(h => h.ref);
    expect(refs).toContain(ids["payment"]!.id);
    expect(refs).not.toContain(ids["payment-dup"]!.id);
    expect(refs).not.toContain(ids["invoice-2"]!.id);
    // Microsecond order, not the id tie-break: both invoice observations moved into one millisecond, the one with the LARGER id first, so a
    // millisecond comparison (equal) would fall to the id order and pick the other. The earlier observation owns the projected amounts.
    const [earlier, later] = [ids["invoice"]!, ids["invoice-2"]!].sort((x, y) => (x.id < y.id ? 1 : -1));
    const ms = (await c.admin.query<{ t: Date }>(`SELECT date_trunc('milliseconds',min(server_recorded_at)) t FROM app.billing_fact WHERE job_id=$1`, [jobId])).rows[0]!.t;
    const retime = await c.admin.connect();
    try {
      await retime.query("BEGIN");
      await retime.query("SET LOCAL session_replication_role=replica");
      await retime.query(`UPDATE app.billing_fact SET server_recorded_at=$2::timestamptz+interval '100 microseconds' WHERE id=$1`, [earlier.id, ms]);
      await retime.query(`UPDATE app.billing_fact SET server_recorded_at=$2::timestamptz+interval '900 microseconds' WHERE id=$1`, [later.id, ms]);
      await retime.query("COMMIT");
    } finally { retime.release(); }
    const owner = earlier.source_event_id === "invoice" ? b.s.extraId : extra2, other = owner === b.s.extraId ? extra2 : b.s.extraId;
    expect((await all(fin, jobId, owner).claim()).billing.invoiceLines, "the earlier observation's extra keeps the amounts").toHaveLength(1);
    expect((await all(fin, jobId, other).claim()).billing.invoiceLines, "the later observation's extra has none").toEqual([]);
  }, 240_000);

  it("row 29: a held reversal reusing a payment's observation id as its reconciliation id hides no payment, and a held credit is not shown as applied", async () => {
    const b = await billingWorld(c, 24000), fin = { id: b.session, ctx: b.ctx }, jobId = b.s.jobId;
    const invoice = { ...await b.invoice(), sourceEventId: "invoice" };
    const payment = b.event("paid", { sourceEventId: "payment", effectiveAt: "2026-10-03T12:00:00Z", reconciliationId: "receipt", amount: { netPence: 41667, vatPence: 8333, grossPence: 50000 } });
    // A reversal of an unknown payment is held (ORIGINAL_MOVEMENT_REQUIRED); the deriver names it by its reconciliation id, here
    // equal to the accepted payment's observation id. Both arrive in one import, so one run accepts the payment and holds the reversal.
    const orphan = b.event("payment_reversed", { sourceEventId: "orphan-reversal", originalEventId: "no-such-payment", reconciliationId: "payment",
      effectiveAt: "2026-10-04T12:00:00Z", amount: { netPence: 1000, vatPence: 200, grossPence: 1200 } });
    await b.repo.import(b.ctx, b.session, jobId, b.importInput([invoice, payment, orphan]));
    const held = (await b.repo.read(b.ctx, b.session, jobId)).invoices[0]!.projection.held;
    expect(held).toEqual([{ sourceEventId: "payment", reason: "ORIGINAL_MOVEMENT_REQUIRED" }]);
    const ids = async () => Object.fromEntries((await c.admin.query<{ id: string; source_event_id: string }>(`SELECT id,source_event_id FROM app.billing_fact WHERE job_id=$1`, [jobId])).rows.map(r => [r.source_event_id, r.id]));
    const refs = async () => (await all(fin, jobId, b.s.extraId).claim()).history.filter(h => h.kind === "billing_fact").map(h => h.ref);
    let id = await ids();
    expect(await refs()).toContain(id["payment"]);
    expect(await refs()).not.toContain(id["orphan-reversal"]);
    // A credit at the same instant as the payment is a policy hold: the run holds every observation and carries the amounts forward.
    const credit = b.event("credited", { sourceEventId: "same-instant-credit", originalEventId: "invoice", effectiveAt: "2026-10-03T12:00:00Z",
      amount: { netPence: 4000, vatPence: 800, grossPence: 4800 }, lineAdjustments: [{ externalInvoiceLineId: "extra", netPence: 4000, vatPence: 800, grossPence: 4800 }] });
    await b.repo.import(b.ctx, b.session, jobId, b.importInput([invoice, payment, orphan, credit]));
    id = await ids();
    expect((await b.repo.read(b.ctx, b.session, jobId)).invoices[0]!.projection.held).toContainEqual({ sourceEventId: "same-instant-credit", reason: "COMPOSITION_REQUIRED" });
    const claim = await all(fin, jobId, b.s.extraId).claim();
    expect(claim.billing.invoiceLines[0]).toMatchObject({ creditedNet: { numerator: "0", denominator: "1" } });
    expect(claim.history.map(h => h.ref)).not.toContain(id["same-instant-credit"]);
    expect(claim.history.map(h => h.ref)).toContain(id["payment"]);
  }, 240_000);
});

describe("wrong company, contract or team is refused on every read", () => {
  let w: ChainWorld, other: ChainWorld, s: Awaited<ReturnType<typeof submitted>>;
  beforeAll(async () => { w = await chainWorld(c); other = await chainWorld(c); s = await submitted(c, w, 40000); }, 240_000);

  it("refuses another company's session, another team's supervisor and another branch's surveyor", async () => {
    const outsiders = await Promise.all([other.members.supervisor.member, other.members.surveyor.member, w.otherSupervisor.member, w.otherSurveyor.member].map(session));
    for (const o of outsiders) {
      const r = all(o, s.jobId, s.extraId);
      for (const read of [r.entitlement, r.asked, r.claim, r.export]) expect(await code(read())).toBe("NOT_FOUND");
      expect((await r.list()).items.some(i => i.extraId === s.extraId)).toBe(false);
      expect((await r.search()).items.some(i => i.extraId === s.extraId)).toBe(false);
    }
    // The wrong-team supervisor still reads its own team's job (the scope is per grant, not a blanket refusal).
    const own = await session(w.members.supervisor.member);
    expect(await code(all(own, s.jobId, s.extraId).claim())).toBe("ok");
    // CC-X1: refused exports are not stored.
    expect((await c.admin.query("SELECT count(*)::int n FROM app.audit_event WHERE event_type='contractor.extra.claim_exported' AND subject_ref=$1", [s.extraId])).rows[0].n).toBe(0);
  });

  it("refuses a mismatched client contract and an extra that is not on the named job", async () => {
    const sup = await session(w.members.supervisor.member), r = all(sup, s.jobId, s.extraId, { clientContractId: randomUUID() });
    for (const read of [r.entitlement, r.asked, r.claim, r.export]) expect(await code(read())).toBe("NOT_FOUND");
    expect((await r.list({ clientContractId: randomUUID() })).items).toEqual([]);
    expect((await r.search({ clientContractId: randomUUID() })).items).toEqual([]);
    expect((await r.search({ clientContractId: w.demo.contractId })).items.some(i => i.extraId === s.extraId)).toBe(true);
    expect((await r.list({ clientContractId: w.demo.contractId })).items.some(i => i.extraId === s.extraId)).toBe(true);
    const right = all(sup, s.jobId, s.extraId, { clientContractId: w.demo.contractId });
    expect(await code(right.asked())).toBe("ok");
    const t = await submitted(c, w, 41000), wrong = all(sup, s.jobId, t.extraId);
    for (const read of [wrong.entitlement, wrong.asked, wrong.claim, wrong.export]) expect(await code(read())).toBe("NOT_FOUND");
  });

  it("[DB-E14] the owner reads their own firm's work list, whole, and nothing else", async () => {
    const own = await session(w.members.owner.member), r = all(own, s.jobId, s.extraId), other = await chainWorld(c), foreign = await submitted(c, other, 42000);
    const list = await r.list();
    // The same rows finance reads; only the clock fields can differ between the two calls.
    const rows = (l: typeof list) => l.items.map(({ ageSeconds: _age, ...item }) => item);
    expect(rows(list)).toEqual(rows(await all(await session(w.members.finance.member), s.jobId, s.extraId).list()));
    expect(list.items.some(i => i.extraId === s.extraId)).toBe(true);
    // Another firm: absent from the list, and the owner's session cannot be used under that firm's context.
    expect(JSON.stringify(list)).not.toContain(foreign.extraId);
    const theirs = await session(other.members.owner.member), theirList = await all(theirs, "", "").list();
    expect(theirList.items.some(i => i.extraId === foreign.extraId)).toBe(true);
    expect(JSON.stringify(theirList)).not.toContain(s.extraId);
    expect(await code(reads().workList(theirs.ctx, own.id, { version: "extra-work-list-query.v1" }))).toBe("PERMISSION_DENIED");
    // Every other caller of app.cr_read_scope refuses the owner; the claim export is the only one that writes (its audit row).
    for (const read of [r.entitlement, r.asked, r.claim, r.export, () => r.search()]) expect(await code(read())).toBe("PERMISSION_DENIED");
    // No new write: the owner still cannot price or approve.
    await expect(approvals().approveExtraStep(await act(w, w.members.owner.member), w.members.owner.member, approveInput(s, 0))).rejects.toMatchObject({ code: expect.stringMatching(/DENIED|FORBIDDEN|NOT_FOUND/u) });
  });

  it("[DB-E14] an owner without a current firm-wide owner grant is refused", async () => {
    const x = await chainWorld(c), own = await session(x.members.owner.member), list = () => all(own, "", "").list();
    expect(await code(list())).toBe("ok");
    await command(c, x, { kind: "grant.revoke", grantId: x.members.owner.grant });
    expect(await code(list())).toBe("PERMISSION_DENIED");
    // No command creates a team-wide owner grant, so the row is copied in by the test administrator.
    await c.admin.query("INSERT INTO app.role_grant(tenant_id,id,membership_id,role,scope_kind,scope_id) VALUES($1,$2,$3,'owner','team',$4)", [x.p.tenantId, randomUUID(), x.members.owner.member.membershipId, x.demo.teamId]);
    expect(await code(list())).toBe("PERMISSION_DENIED");
  });

  it("[DB-E14] an owner or finance member removed from the firm, or past their end date, reads nothing on the next request", async () => {
    const x = await chainWorld(c);
    for (const role of ["finance", "owner"] as const) {
      const { member } = x.members[role], opened = await session(member), list = () => all(opened, "", "").list();
      await list();
      await c.admin.query("UPDATE app.membership SET expires_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [x.p.tenantId, member.membershipId]);
      expect(await code(list()), `${role} past their end date`).toBe("PERMISSION_DENIED");
      await c.admin.query("UPDATE app.membership SET expires_at=NULL WHERE tenant_id=$1 AND id=$2", [x.p.tenantId, member.membershipId]);
      await list();
      await command(c, x, { kind: "membership.revoke", membershipId: member.membershipId });
      expect(await code(list()), `${role} removed`).toBe("PERMISSION_DENIED");
    }
  });
  it("refuses the operative, read-only, admin and the client approver on every read, and a revoked grant", async () => {
    for (const m of [w.members.operative.member, w.members.read_only.member, w.members.client_approver.member, w.members.admin.member]) {
      const r = all(await session(m), s.jobId, s.extraId);
      for (const read of [r.entitlement, r.asked, r.claim, r.export, () => r.list(), () => r.search()]) expect(await code(read()), m.membershipId).toBe("PERMISSION_DENIED");
    }
    const sur = await session(w.members.surveyor.member);
    expect(await code(all(sur, s.jobId, s.extraId).asked())).toBe("ok");
    await command(c, w, { kind: "grant.revoke", grantId: w.members.surveyor.grant });
    const r = all(sur, s.jobId, s.extraId);
    for (const read of [r.entitlement, r.asked, r.claim, r.export]) expect(await code(read())).toBe("NOT_FOUND");
    expect((await r.list()).items).toEqual([]);
    expect((await r.search()).items).toEqual([]);
  });

  it("refuses malformed identifiers and widened queries before reading", async () => {
    const sup = await session(w.members.supervisor.member);
    expect(await code(reads().claimRecord(sup.ctx, sup.id, "not-a-uuid", s.extraId))).toBe("INVALID_QUERY");
    expect(await code(reads().workList(sup.ctx, sup.id, { version: "extra-work-list-query.v1", residentEmail: "x@y.invalid" }))).toBe("INVALID_QUERY");
    expect(await code(reads().workList(sup.ctx, randomUUID(), { version: "extra-work-list-query.v1" }))).not.toBe("ok");
    for (const q of [{ residentEmail: "x@y.invalid" }, { status: "everything" }, { limit: 0 }, { limit: 201 }, { raisedFrom: "2026-12-02T00:00:00.000Z", raisedTo: "2026-12-01T00:00:00.000Z" }])
      expect(await code(reads().claimSearch(sup.ctx, sup.id, { version: "extra-claim-search-query.v1", ...q })), JSON.stringify(q)).toBe("INVALID_QUERY");
    expect(await code(reads().claimSearch(sup.ctx, randomUUID(), { version: "extra-claim-search-query.v1" }))).not.toBe("ok");
  });

  it("never returns resident contact, capture text or a client recipient", async () => {
    const sup = await session(w.members.supervisor.member), r = all(sup, s.jobId, s.extraId);
    const text = JSON.stringify([await r.entitlement(), await r.asked(), await r.claim(), await r.export(), await r.list(), await r.search()]);
    const resident = (await c.admin.query("SELECT capture_text FROM app.variation WHERE id=$1", [s.extraId])).rows[0].capture_text as string;
    expect(text).not.toContain(resident);
    expect(text).not.toMatch(/@[^"]*\.invalid/u);
  });
});

describe("the client's narrow projection", () => {
  it("returns order lines, claimed, rate item and the client's own decisions only, under current authority", async () => {
    const w = await chainWorld(c), s = await submitted(c, w, 150000), repo = approvals();
    await repo.approveExtraStep(await act(w, w.members.supervisor.member), w.members.supervisor.member, approveInput(s, 0));
    await repo.approveExtraStep(await act(w, w.supervisor2.member), w.supervisor2.member, approveInput(s, 1));
    const actor = w.members.client_approver.member.membershipId, recipient = await emailOf(c, w, actor);
    const signin = randomUUID().replaceAll("-", "").repeat(2), sd = randomUUID().replaceAll("-", "").repeat(2);
    await repo.issueClientApproval(await act(w, w.members.surveyor.member), w.members.surveyor.member, { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId,
      requestId: s.requestId, approverMembershipId: actor, recipient, linkToken: newToken(), signinDigest: signin, expiresAt: new Date(Date.now() + 3600_000) });
    await identity.query("SELECT identity.extra_customer_use($1,$2,$3,$4,$5,'redeem')", [w.p.tenantId, s.jobId, actor, signin, sd]);
    const project = (input: Record<string, unknown>, who = actor, digest = sd) => identity.query("SELECT identity.extra_customer_entitlement($1,$2,$3,$4,$5::jsonb) r",
      [w.p.tenantId, s.jobId, who, digest, { version: "extra-customer.v1", action: "entitlement", jobId: s.jobId, requestId: s.requestId, ...input }]).then(r => r.rows[0].r);
    const view = await project({});
    const text0 = (x: unknown) => JSON.stringify(x);
    expect(Object.keys(view).sort()).toEqual(["claimed", "decision", "inclusionRule", "orderLines", "ownDecisions", "rateItem", "requestId", "requestRevision", "version"]);
    expect(view).toMatchObject({ version: "extra-client-entitlement.v1", requestId: s.requestId, ownDecisions: [], inclusionRule: { status: "not_recorded", source: "CC-S2" },
      // The fixture price records "additional" (EP-CC-S2a): the client sees its outcome and reason code, never the rationale.
      decision: { status: "recorded", outcome: "additional", reasonCode: "not_on_order" }, claimed: { status: "not_recorded", source: "CC-S1" } });
    expect(text0(view)).not.toContain("the work is not on the order");
    expect(view.orderLines.length).toBeGreaterThan(0);
    const text = JSON.stringify(view);
    for (const hidden of ["rationale", "basisNote", "fee", "statement", recipient, "supervisor", "membership", "residentConfirmation"]) expect(text).not.toContain(hidden);
    // The client decides; the projection then lists that decision as its own.
    await identity.query("SELECT identity.extra_customer_approval($1,$2,$3,$4,$5::jsonb) r", [w.p.tenantId, s.jobId, actor, sd,
      { version: "extra-customer.v1", action: "decide", jobId: s.jobId, requestId: s.requestId, commandId: randomUUID(), revisionHash: s.hash, netPence: s.net, decision: "approve" }]);
    expect((await project({})).ownDecisions).toMatchObject([{ requestId: s.requestId, decision: "approve", netPence: 150000, reasonCode: null }]);
    // Refusals: another approver, another request, a supplied amount, another session digest, and lost authority.
    const refused = async (p: Promise<unknown>) => expect(await p.then(() => "ok", (e: { code?: string }) => e.code)).toBe("42501");
    await refused(project({}, w.client2.member.membershipId));
    await refused(project({ requestId: randomUUID() }));
    await refused(project({ netPence: 1 }));
    await refused(project({}, actor, "0".repeat(64)));
    await refused(identity.query("SELECT identity.extra_customer_entitlement($1,$2,$3,$4,$5::jsonb)", [randomUUID(), s.jobId, actor, sd, { version: "extra-customer.v1", action: "entitlement", jobId: s.jobId, requestId: s.requestId }]));
    await command(c, w, { kind: "grant.revoke", grantId: w.members.client_approver.grant });
    await refused(project({}));
    // The runtime role cannot call the client projection; the identity role cannot call the contractor reads.
    expect(await code(c.runtime.query("SELECT identity.extra_customer_entitlement($1,$2,$3,$4,'{}'::jsonb)", [w.p.tenantId, s.jobId, actor, sd]))).toBe("42501");
    expect(await code(identity.query("SELECT app.cr_read_scope($1)", [randomUUID()]))).toBe("42501");
    expect(await code(identity.query("SELECT app.cr_fee_trail($1,$2,$3)", [randomUUID(), s.jobId, s.extraId]))).toBe("42501");
  }, 240_000);
});

// Repair round 1 (P2): the reader derives the effective state as app.xa_latest_kind does, so a duplicate fact reversed by an unlink
// no longer hides the extra. The reversed event stays in the claim record, flagged.
describe("approve -> duplicate -> unlink restores the effective state", () => {
  let w: ChainWorld, sup: S, fin: S;
  beforeAll(async () => {
    w = await chainWorld(c);
    [sup, fin] = await Promise.all([w.members.supervisor, w.members.finance].map(a => session(a.member)));
  }, 240_000);
  async function linked(approve: boolean) {
    const s = await submitted(c, w, 40000), actor = w.members.supervisor.member, ctx = await act(w, actor);
    if (approve) await approvals().approveExtraStep(ctx, actor, approveInput(s, 0));
    const canonicalId = await raiseOn(c, w, s.jobId);
    await fixturePrice(c, approvals(), await act(w, w.members.surveyor.member), w.members.surveyor.member, { commandId: randomUUID(), jobId: s.jobId, extraId: canonicalId, netPence: 40000 });
    const canonical = await approvals().submitExtra(ctx, actor, { version: "submit-extra.v1", commandId: randomUUID(), jobId: s.jobId, extraId: canonicalId });
    await approvals().approveExtraStep(ctx, actor, approveInput({ jobId: s.jobId, requestId: String(canonical.requestId), hash: String(canonical.revisionHash), net: 40000 }, 0));
    const link = await approvals().markDuplicate(ctx, actor, { version: "mark-duplicate.v1", commandId: randomUUID(), jobId: s.jobId, duplicateId: s.extraId, canonicalId });
    const extras = new ExtraRepository(c.runtime);
    const unlink = async () => extras.unlinkDuplicate(ctx, { version: "extra-duplicate-unlink.v1", commandId: randomUUID(), jobId: s.jobId, actorMembershipId: actor.membershipId,
      linkId: String(link.linkId), expectedRevision: (await extras.readDuplicateLinks(ctx, s.jobId)).revision, reasonCode: "not_same_work" });
    return { s, unlink };
  }

  it("an approved, unexported extra wrongly marked duplicate returns to finance's work list once unlinked", async () => {
    const { s, unlink } = await linked(true);
    // While the link stands the extra is closed as a duplicate.
    expect(await itemOf(fin, s.extraId)).toBeUndefined();
    await unlink();
    // The raw last event is still `duplicate`; the effective state is `approved`.
    expect((await c.admin.query("SELECT kind FROM app.extra_event WHERE tenant_id=$1 AND variation_id=$2 ORDER BY sequence DESC LIMIT 1", [w.p.tenantId, s.extraId])).rows).toEqual([{ kind: "duplicate" }]);
    expect((await c.admin.query("SELECT app.xa_latest_kind($1,$2,$3) k", [w.p.tenantId, s.jobId, s.extraId])).rows).toEqual([{ k: "approved" }]);
    expect(await itemOf(fin, s.extraId)).toMatchObject({ state: "approved_not_exported", ownerRoles: ["finance"], nextAction: "export" });
    // #1273 LATER: the unlink restored this state, so the item's age counts from the unlink, not from the earlier approval.
    const unlinkedAt = (await c.admin.query("SELECT server_recorded_at FROM app.extra_duplicate_link WHERE tenant_id=$1 AND duplicate_id=$2 AND kind='unlink'", [w.p.tenantId, s.extraId])).rows[0].server_recorded_at as Date;
    expect((await itemOf(fin, s.extraId))?.stateSince).toBe(unlinkedAt.toISOString());
    expect(await itemOf(fin, s.extraId, { states: ["approved_not_exported"] })).toBeDefined();
    const asked = await all(fin, s.jobId, s.extraId).asked();
    expect(asked).toMatchObject({ approvedNetPence: 40000, pendingNetPence: null });
    expect(asked.revisions.map(r => r.status)).toEqual(["approved"]);
    const claim = await all(fin, s.jobId, s.extraId).claim();
    const events = claim.history.filter(h => h.kind === "event").map(h => [h.detail.kind, h.detail.reversedByUnlink]);
    expect(events.at(-1)).toEqual(["duplicate", true]);
    expect(events.filter(([, reversed]) => reversed === true)).toHaveLength(1);
    expect(claim.history.filter(h => h.kind === "duplicate_link").map(h => h.detail.kind)).toEqual(["link", "unlink"]);
  });

  it("an extra marked duplicate while awaiting approval reads as awaiting its reopened request once unlinked", async () => {
    const { s, unlink } = await linked(false);
    expect(await itemOf(sup, s.extraId)).toBeUndefined();
    await unlink();
    expect(await itemOf(sup, s.extraId)).toMatchObject({ state: "waiting_for_contractor_approval", nextAction: "approve_or_reject" });
    const asked = await all(sup, s.jobId, s.extraId).asked();
    expect(asked.revisions.map(r => [r.requestRevision, r.status])).toEqual([[1, "duplicate"], [2, "pending"]]);
    expect(asked).toMatchObject({ pendingNetPence: 40000, approvedNetPence: null });
  });
});

// Repair round 2 (P2): every fact a read classifies comes from ONE statement, hence one READ COMMITTED snapshot. A final
// approval committed by another connection mid-read is seen whole or not at all, never as an old lifecycle beside a new outcome.
describe("reads come from one consistent snapshot", () => {
  let w: ChainWorld, sup: S;
  beforeAll(async () => { w = await chainWorld(c); sup = await session(w.members.supervisor.member); }, 240_000);
  /** A runtime pool that records the read connection's statements and runs `between` (committing elsewhere) after the scope call. */
  function interleaved(between: () => Promise<void>, statements: string[]) {
    let fired = false;
    return new Proxy(c.runtime, { get(target, key) {
      if (key === "connect") return async () => {
        const client = await target.connect();
        return new Proxy(client, { get(connection, property) {
          if (property === "query") return async (sql: string, values?: unknown[]) => {
            statements.push(sql);
            const result = await connection.query(sql, values);
            if (!fired && sql.includes("app.cr_read_scope(")) { fired = true; await between(); }
            return result;
          };
          const value = Reflect.get(connection, property);
          return typeof value === "function" ? value.bind(connection) : value;
        } });
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }

  it("a final approval committed mid-read is classified consistently, and every fact table is read by one statement", async () => {
    const s = await submitted(c, w, 25000);
    expect(await itemOf(sup, s.extraId)).toMatchObject({ state: "waiting_for_contractor_approval" });
    const statements: string[] = [];
    const pool = interleaved(async () => {
      await approvals().approveExtraStep(await act(w, w.members.supervisor.member), w.members.supervisor.member, approveInput(s, 0));
    }, statements);
    const list = await new ExtraCommercialReadRepository(pool as Pool).workList(sup.ctx, sup.id, { version: "extra-work-list-query.v1" });
    // The approval committed before the facts statement began, so the one snapshot holds both its outcome and its event.
    expect(list.items.find(i => i.extraId === s.extraId)).toMatchObject({ state: "approved_not_exported" });
    // Exactly one statement reads the extra, approval and billing tables; no second SELECT can see a later commit.
    const factTables = ["app.extra_event", "app.extra_approval_request", "app.extra_approval_outcome", "app.extra_approval_step_fact", "app.billing_export_line", "app.billing_fact", "app.variation "];
    const readers = statements.filter(q => factTables.some(t => q.includes(t)));
    expect(readers).toHaveLength(1);
    expect(readers[0]!.startsWith("WITH ")).toBe(true);
    for (const t of factTables) expect(readers[0]).toContain(t);
  });

  it("the entitlement context, asked-against-approved and claim record each read their facts in one statement", async () => {
    const s = await submitted(c, w, 26000);
    for (const method of ["entitlementContext", "askedAgainstApproved", "claimRecord"] as const) {
      const statements: string[] = [];
      const repo = new ExtraCommercialReadRepository(interleaved(async () => undefined, statements) as Pool);
      await repo[method](sup.ctx, sup.id, s.jobId, s.extraId);
      expect(statements.filter(q => q.includes("app.extra_event") || q.includes("app.extra_approval_request")), method).toHaveLength(1);
    }
  });
});

// Desktop review P1: an unbounded band with steps: [] gives a contract_rule step that xa_open_request completes only when
// priced, so an unpriced submission leaves it pending. That is a valid state and reads as waiting for pricing, never a 409.
describe("unpriced submission under a contract-rule band", () => {
  let w: ChainWorld, sup: S, sur: S;
  beforeAll(async () => {
    w = await chainWorld(c);
    await reviseRules(c, w, { version: "approval-rules.v1", proceedLimit: { pence: 25000, currency: "GBP" }, bands: [{ upToPence: null, steps: [] }],
      clientApproval: { kind: "none" }, evidence: { photosRequired: true, residentConfirmationRequired: false } });
    [sup, sur] = await Promise.all([w.members.supervisor, w.members.surveyor].map(a => session(a.member)));
  }, 240_000);

  it("reads the pending contract_rule step as waiting_for_pricing through the real submit path, then approves by rule once priced", async () => {
    const s = await submitted(c, w, null);
    // The stored request really is unpriced, with one contract_rule step and no step fact or outcome.
    const stored = (await c.admin.query(`SELECT r.net_pence,r.requirement->'steps' steps,
       (SELECT count(*)::int FROM app.extra_approval_step_fact f WHERE (f.tenant_id,f.request_id)=(r.tenant_id,r.id)) facts,
       (SELECT count(*)::int FROM app.extra_approval_outcome o WHERE (o.tenant_id,o.request_id)=(r.tenant_id,r.id)) outcomes
      FROM app.extra_approval_request r WHERE r.tenant_id=$1 AND r.id=$2`, [w.p.tenantId, s.requestId])).rows[0];
    expect(stored).toMatchObject({ net_pence: null, facts: 0, outcomes: 0 });
    expect(stored.steps).toEqual([{ index: 0, kind: "contract_rule", role: "contract_rule" }]);
    // The whole list answers, with this extra waiting for the surveyor to price it.
    const list = await all(sup, "", "").list();
    expect(list.items.find(i => i.extraId === s.extraId)).toMatchObject({ state: "waiting_for_pricing", ownerRoles: ["surveyor"], nextAction: "price" });
    expect(await itemOf(sur, s.extraId, { states: ["waiting_for_pricing"] })).toBeDefined();
    expect(await all(sup, s.jobId, s.extraId).asked()).toMatchObject({ latestUnpricedPending: true, pendingNetPence: null, approvedNetPence: null });
    // Pricing the submitted extra opens a priced request; the contract rule completes it in the same transaction.
    await fixturePrice(c, approvals(), await act(w, w.members.surveyor.member), w.members.surveyor.member, { commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, netPence: 12000 });
    expect(await itemOf(sup, s.extraId)).toMatchObject({ state: "approved_not_exported" });
    expect(await all(sup, s.jobId, s.extraId).asked()).toMatchObject({ approvedNetPence: 12000, latestUnpricedPending: false });
  });
});
