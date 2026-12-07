// EP-CC-S2c: the contractor's commercial reads show the entitlement state the 0787 guard enforces, and the 0788 request evidence list
// (docs/contracts/extra-commercial-reads-v1.md). Real PostgreSQL 16; made-up data only (Gate G1 closed).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ContractorRepository, ExtraApprovalRepository, ExtraCommercialReadRepository, SiteExtraRepository, WorkOrderRepository, demoFile, demoRow, verifiedTenantContextFromMembership,
  withTenant, type AuthenticatedMembership } from "../src/index.js";
import { chainWorld, cluster, command, demoRules, raiseOn, type ChainWorld, type Cluster } from "./extra-approval-chain-fixtures.js";
import { digestOf } from "./contractor-practice-session-fixtures.js";
import { decideV1, latestDecisionOf, orderRevisionOf, priceV2 } from "./extra-price-v2-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";

let c: Cluster, w: ChainWorld, repo: ExtraApprovalRepository;
const as = async (m: AuthenticatedMembership) => testActorContext(c.admin, await w.ctx, m);
const surveyor = () => w.members.surveyor.member, sup = () => w.members.supervisor.member, op = () => w.members.operative.member;
const q = async (sql: string, args: unknown[] = []) => (await c.admin.query(sql, args)).rows;
const reads = () => new ExtraCommercialReadRepository(c.runtime);

async function session(member: AuthenticatedMembership) {
  const id = randomUUID();
  await c.admin.query(`INSERT INTO control_plane.contractor_practice_session(session_id,tenant_id,membership_id,identity_user_id,session_digest,created_at,expires_at)
    SELECT $1,$2,$3,$4,$5,r.t,r.t+interval '7 days' FROM (SELECT clock_timestamp() t) r`, [id, member.tenantId, member.membershipId, member.identityUserId, digestOf(id)]);
  return { id, ctx: verifiedTenantContextFromMembership(member, { kind: "contractor_practice", credential: id }) };
}
let sur: Awaited<ReturnType<typeof session>>;
const context = (jobId: string, extraId: string) => reads().entitlementContext(sur.ctx, sur.id, jobId, extraId);
const claim = (jobId: string, extraId: string) => reads().claimRecord(sur.ctx, sur.id, jobId, extraId);
const item = async (extraId: string) => (await reads().workList(sur.ctx, sur.id, { version: "extra-work-list-query.v1" })).items.find(i => i.extraId === extraId);

/** Revise the contract so new jobs carry this inclusion rule (or none). */
async function contract(inclusion: "yes" | "no" | "unknown" | null) {
  const contracts = await new ContractorRepository(c.runtime).query(w.p, { version: "contractor-query.v1", tenantId: w.p.tenantId, resource: "contracts" });
  const { inclusionRule: _old, ...document } = contracts.contracts.filter(x => x.client_id === w.demo.clientId).at(-1)!.document as Record<string, unknown>;
  await command(c, w, { kind: "contract.revise", clientId: w.demo.clientId, contractId: w.demo.contractId, rules: demoRules,
    document: { ...document, reference: `S2C ${randomUUID()}`.slice(0, 40), ...(inclusion ? { inclusionRule: { ratesIncludeAncillaries: inclusion, clause: "Fictional clause 4.2" } } : {}) } });
}
async function job() {
  const n = w.nextOrder++;
  await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, n)]) });
  const jobId = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND reference=$2", [w.p.tenantId, `WO-DEMO-${String(n).padStart(3, "0")}`]))[0]?.job_id as string | undefined
    ?? (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1", [w.p.tenantId]))[0].job_id as string;
  return { n, jobId };
}
const reimport = (n: number, over: Record<string, unknown>) => new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
  csv: demoFile([demoRow(w.demo, n, { expectedRevision: 1, ...over })]) });
const submit = async (jobId: string, extraId: string) => repo.submitExtra(await as(sup()), sup(), { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId });
const bindingOf = async (requestId: unknown) => String((await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [requestId]))[0].binding_id);
const decide = async (i: { jobId: string; extraId: string; bindingId: string }, outcome: Parameters<typeof decideV1>[1], reason = "not_on_order", rationale = "Fictional: the work is not on the order") =>
  repo.decideEntitlement(await as(surveyor()), surveyor(), decideV1({ ...i, workOrderRevisionId: await orderRevisionOf(c, i.jobId), expectedDecisionNumber: await latestDecisionOf(c, i.extraId) },
    outcome, reason, rationale));
/** A free-text extra, quoted by the surveyor and submitted: flagged no_rate_code and manual_price, its rule step held. */
async function quoted(net: number) {
  const a = await job(), extraId = await raiseOn(c, w, a.jobId);
  await repo.priceExtra(await as(surveyor()), surveyor(), priceV2({ commandId: randomUUID(), jobId: a.jobId, extraId, netPence: net }));
  const s = await submit(a.jobId, extraId);
  return { n: a.n, jobId: a.jobId, extraId, bindingId: await bindingOf(s.requestId), requestId: String(s.requestId) };
}
/** A coded extra captured by the operative and submitted. */
async function coded(code: string, quantity: string) {
  const a = await job();
  const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op()), op(), { commandId: randomUUID(), jobId: a.jobId, sorCode: code, quantity, note: "Fictional coded extra" });
  const s = await submit(a.jobId, x.variationId);
  return { n: a.n, jobId: a.jobId, extraId: x.variationId, bindingId: await bindingOf(s.requestId), requestId: String(s.requestId) };
}

beforeAll(async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  c = await cluster(); w = await chainWorld(c); repo = new ExtraApprovalRepository(c.runtime);
  sur = await session(surveyor());
}, 300_000);
afterAll(async () => { await c?.close(); vi.unstubAllEnvs(); });

describe("a flagged extra (#1152 item 2)", () => {
  it("is sent to the surveyor to decide, then held unclear, then released by additional; the context and the claim record show each decision", async () => {
    const s = await quoted(23000);
    // Undecided: the surveyor decides, never the supervisor.
    expect(await item(s.extraId)).toMatchObject({ state: "waiting_for_entitlement_decision", ownerRoles: ["surveyor"], nextAction: "decide_entitlement" });
    const ctx0 = await context(s.jobId, s.extraId);
    expect(ctx0.flags).toEqual(expect.arrayContaining(["no_rate_code", "manual_price"]));
    expect(ctx0.decision).toEqual({ bindingId: s.bindingId, flags: ctx0.flags, latestDecisionNumber: 0, validDecision: null, staleDecision: false, inheritedOutcome: null,
      needsReprice: false, blocked: true });
    // The request's evidence list (0788): a quoted extra with no photo records an empty list, which is not "not recorded".
    expect(ctx0.requestEvidence).toEqual({ status: "recorded", requestId: s.requestId, requestRevision: 1, items: [] });
    // Unclear: held for an instruction, still with the surveyor. The rationale is the contractor's own and is shown here.
    await decide(s, "unclear", "needs_client_instruction", "Fictional: ask the client whether the order covers it");
    expect(await item(s.extraId)).toMatchObject({ state: "held_unclear", ownerRoles: ["surveyor"], nextAction: "obtain_instruction" });
    const ctx1 = await context(s.jobId, s.extraId);
    expect(ctx1.decision).toMatchObject({ latestDecisionNumber: 1, staleDecision: false, blocked: true,
      validDecision: { decisionNumber: 1, bindingId: s.bindingId, workOrderRevisionId: await orderRevisionOf(c, s.jobId), outcome: "unclear", reasonCode: "needs_client_instruction",
        rationale: "Fictional: ask the client whether the order covers it", actorMembershipId: surveyor().membershipId } });
    // Additional: the held rule step resumes, so the extra leaves the entitlement states.
    await decide(s, "additional");
    const after = await item(s.extraId);
    expect(after?.state).not.toMatch(/entitlement|held_unclear|included_withdraw/u);
    expect((await context(s.jobId, s.extraId)).decision).toMatchObject({ latestDecisionNumber: 2, validDecision: { outcome: "additional" }, blocked: false });
    const record = await claim(s.jobId, s.extraId);
    expect(record.entitlement.decisions.map(d => [d.decisionNumber, d.outcome])).toEqual([[1, "unclear"], [2, "additional"]]);
    expect(record.entitlement.current).toMatchObject({ bindingId: s.bindingId, latestDecisionNumber: 2, blocked: false });
    expect(record.entitlement.inclusionRule).toMatchObject({ ratesIncludeAncillaries: "unknown" });
    expect(record.requestEvidence).toEqual([{ status: "recorded", requestId: s.requestId, requestRevision: 1, items: [] }]);
    expect(record.history.filter(h => h.kind === "entitlement_decided").map(h => h.detail)).toEqual([
      { decisionNumber: 1, outcome: "unclear", reasonCode: "needs_client_instruction", bindingId: s.bindingId },
      { decisionNumber: 2, outcome: "additional", reasonCode: "not_on_order", bindingId: s.bindingId }]);
  });

  it("a fresh decision restarts the item's age, so an older extra decided later lists after one decided earlier (#1166 desktop P2 6)", async () => {
    const older = await quoted(23100), newer = await quoted(23200);
    await decide(newer, "unclear", "needs_client_instruction");
    // Ages are whole seconds: keep the two decisions in different seconds so the order is not a tie broken by id.
    await new Promise(r => setTimeout(r, 1_100));
    await decide(older, "unclear", "needs_client_instruction");
    const decidedAt = async (extraId: string) => ((await q("SELECT decided_at FROM app.extra_entitlement_decision WHERE variation_id=$1 ORDER BY decision_number DESC LIMIT 1", [extraId]))[0].decided_at as Date).toISOString();
    const a = await item(older.extraId), b = await item(newer.extraId);
    expect(a).toMatchObject({ state: "held_unclear", stateSince: await decidedAt(older.extraId) });
    expect(b).toMatchObject({ state: "held_unclear", stateSince: await decidedAt(newer.extraId) });
    expect(a!.ageSeconds).toBeLessThanOrEqual(b!.ageSeconds);
    const order = (await reads().workList(sur.ctx, sur.id, { version: "extra-work-list-query.v1", states: ["held_unclear"] })).items.map(i => i.extraId);
    expect(order.indexOf(newer.extraId)).toBeLessThan(order.indexOf(older.extraId));
  });
  it("an included decision offers withdrawal", async () => {
    const s = await quoted(9000);
    await decide(s, "included_in_rate", "same_as_ordered_item");
    expect(await item(s.extraId)).toMatchObject({ state: "included_withdraw", nextAction: "withdraw" });
  });

  it("a request opened before 0788 reads not_recorded, never an empty list", async () => {
    const s = await quoted(9100);
    await c.admin.query("SET session_replication_role=replica");
    try {
      await c.admin.query("DELETE FROM app.extra_request_evidence WHERE request_id=$1", [s.requestId]);
      await c.admin.query("DELETE FROM app.extra_request_evidence_list WHERE request_id=$1", [s.requestId]);
    } finally { await c.admin.query("SET session_replication_role=origin"); }
    expect((await context(s.jobId, s.extraId)).requestEvidence).toEqual({ status: "not_recorded", requestId: s.requestId, requestRevision: 1 });
  });
});

describe("an unflagged extra the guard still holds (contract says no)", () => {
  beforeAll(async () => { await contract("no"); }, 120_000);

  it("reads the contract's inclusion rule and no flags", async () => {
    const s = await coded("CLEAR-GUTTER", "2");
    const ctx = await context(s.jobId, s.extraId);
    expect(ctx.inclusionRule).toEqual({ recorded: true, ratesIncludeAncillaries: "no", clause: "Fictional clause 4.2" });
    expect(ctx.flags).toEqual([]);
    expect(ctx.decision).toMatchObject({ blocked: false, validDecision: null });
    expect((await item(s.extraId))?.state).not.toMatch(/entitlement|held_unclear/u);
  });

  it("a current unclear decision on an unflagged binding is held unclear (not sent to the supervisor)", async () => {
    const s = await coded("CLEAR-GUTTER", "2");
    await decide(s, "unclear", "needs_client_instruction");
    expect(await item(s.extraId)).toMatchObject({ state: "held_unclear", nextAction: "obtain_instruction" });
    expect((await context(s.jobId, s.extraId)).decision).toMatchObject({ blocked: true, validDecision: { outcome: "unclear" } });
  });

  it("an order revision since the decision makes it stale: the surveyor decides again against the new revision", async () => {
    const s = await coded("CLEAR-GUTTER", "2");
    await decide(s, "unclear", "needs_client_instruction");
    await reimport(s.n, { dueOn: "2026-10-29" });
    expect(await item(s.extraId)).toMatchObject({ state: "waiting_for_entitlement_decision", nextAction: "decide_entitlement" });
    expect((await context(s.jobId, s.extraId)).decision).toMatchObject({ latestDecisionNumber: 1, validDecision: null, staleDecision: true, needsReprice: false, blocked: true });
  });
});

describe("a price that no longer matches the current order", () => {
  it("is sent back for pricing whatever the decision says", async () => {
    await contract(null);
    const s = await coded("REPAIR-DOOR", "3");
    await decide(s, "additional", "quantity_exceeds_order");
    // The claimed line raised to cover the claim: the old net would be wrong, and no decision clears it (0787 §4).
    await reimport(s.n, { lines: [{ clientLineReference: "L1", sorCode: "REPAIR-DOOR", quantity: "3" }, ...(demoRow(w.demo, s.n).lines as unknown[]).slice(1)] });
    expect(await q("SELECT app.xa_entitlement_needs_reprice($1,$2,$3,$4) v", [w.p.tenantId, s.jobId, s.extraId, s.bindingId])).toEqual([{ v: true }]);
    // #1158: the submitted price is corrected in place (correct-held-extra.v1), so the action is correct_price.
    expect(await item(s.extraId)).toMatchObject({ state: "waiting_for_pricing", ownerRoles: ["surveyor"], nextAction: "correct_price" });
    expect((await context(s.jobId, s.extraId)).decision).toMatchObject({ needsReprice: true, blocked: true });
  });
});

describe("grants (0789)", () => {
  it("the runtime may call the four read routines and nothing else new; they stay invoker routines owned by the migration role", async () => {
    const rows = await q(`SELECT p.proname,p.prosecdef,r.rolname owner,has_function_privilege('jobguard_runtime',p.oid,'EXECUTE') runtime,
      has_function_privilege('jobguard_identity',p.oid,'EXECUTE') identity,has_function_privilege('jobguard_infrastructure',p.oid,'EXECUTE') infrastructure,
      EXISTS(SELECT 1 FROM aclexplode(p.proacl) WHERE grantee=0 AND privilege_type='EXECUTE') public
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
      WHERE n.nspname='app' AND p.proname LIKE 'xa_entitlement%' ORDER BY p.proname`);
    expect(rows).toEqual(["xa_entitlement_blocked", "xa_entitlement_flags", "xa_entitlement_guard", "xa_entitlement_inherited_outcome", "xa_entitlement_needs_reprice",
      "xa_entitlement_valid_outcome"].map(proname => ({ proname, prosecdef: false, owner: "jobguard_migration",
      runtime: !["xa_entitlement_blocked", "xa_entitlement_guard"].includes(proname), identity: false, infrastructure: false, public: false })));
  });

  it("called by the runtime for another company's extra, the four routines read nothing: the same answer as for ids that do not exist (#1166 LATER 3)", async () => {
    type Ids = { tenant: string; jobId: string; extraId: string; bindingId: string };
    const call = (ctx: Parameters<typeof withTenant>[1], i: Ids) => withTenant(c.runtime, ctx, async db =>
      (await db.$client.query(`SELECT app.xa_entitlement_flags($1,$2,$3,$4) flags,app.xa_entitlement_valid_outcome($1,$2,$3,$4) valid,
        app.xa_entitlement_needs_reprice($1,$2,$3,$4) reprice,app.xa_entitlement_inherited_outcome($1,$2,$3,$4) inherited`, [i.tenant, i.jobId, i.extraId, i.bindingId])).rows[0]);
    const ids = (x: { jobId: string; extraId: string; bindingId: string }): Ids => ({ tenant: w.p.tenantId, jobId: x.jobId, extraId: x.extraId, bindingId: x.bindingId });
    // Positive controls (Neon on #1283): extras whose owning company sees a non-empty answer from each routine.
    // 1. Flags: a quoted free-text extra is flagged no_rate_code and manual_price.
    const flagged = ids(await quoted(23000));
    // 2. A valid decision, then 3. an inherited one: decided unclear, rejected, revised; the new binding inherits the unclear outcome.
    await contract(null);
    const held = await coded("CLEAR-GUTTER", "2");
    await decide(held, "unclear", "needs_client_instruction");
    const decided = ids(held);
    const r = (await q("SELECT revision_hash,net_pence FROM app.extra_approval_request WHERE id=$1", [held.requestId]))[0];
    await repo.rejectExtra(await as(sup()), sup(), { version: "reject-extra.v1", commandId: randomUUID(), jobId: held.jobId, requestId: held.requestId, stepIndex: 0,
      revisionHash: String(r.revision_hash), netPence: Number(r.net_pence), reasonCode: "price_not_agreed" });
    const revised = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: held.jobId, extraId: held.extraId,
      basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "1" }, reason: "response_to_rejection", answersRequestId: held.requestId });
    const inheriting = { ...decided, bindingId: String(revised.bindingId) };
    // 4. Reprice: the order's claimed line rises after pricing, so the submitted price no longer matches the current order.
    const stale = await coded("REPAIR-DOOR", "3");
    await decide(stale, "additional", "quantity_exceeds_order");
    await reimport(stale.n, { lines: [{ clientLineReference: "L1", sorCode: "REPAIR-DOOR", quantity: "3" }, ...(demoRow(w.demo, stale.n).lines as unknown[]).slice(1)] });
    const repriced = ids(stale);

    const own = async (i: Ids) => call(await as(surveyor()), i);
    expect((await own(flagged)).flags).toEqual(expect.arrayContaining(["no_rate_code", "manual_price"]));
    expect((await own(decided)).valid).toBe("unclear");
    expect((await own(inheriting)).inherited).toBe("unclear");
    expect((await own(repriced)).reprice).toBe(true);

    const other = await chainWorld(c), outsider = other.members.surveyor.member;
    const outside = await testActorContext(c.admin, await other.ctx, outsider);
    const missing = await call(outside, { tenant: w.p.tenantId, jobId: randomUUID(), extraId: randomUUID(), bindingId: randomUUID() });
    expect({ flags: missing.flags ?? [], valid: missing.valid, reprice: missing.reprice, inherited: missing.inherited }).toEqual({ flags: [], valid: null, reprice: false, inherited: null });
    // The other company's session, naming the owner's tenant or its own, reads none of it.
    for (const target of [flagged, decided, inheriting, repriced].flatMap(i => [i, { ...i, tenant: other.p.tenantId }]))
      expect(await call(outside, target), JSON.stringify(target)).toEqual(missing);
  });
});
