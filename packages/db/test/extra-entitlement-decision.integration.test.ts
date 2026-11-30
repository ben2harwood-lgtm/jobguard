// EP-CC-S2a: is the extra really extra? (docs/contracts/extra-entitlement-v1.md) on real PostgreSQL 16. Made-up data only.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ExtraApprovalRepository, SiteExtraRepository, SorRepository, WorkOrderRepository, demoFile, demoRow, demoSorItems, type AuthenticatedMembership } from "../src/index.js";
import { approveInput, chainWorld, cluster, command, demoRules, emailOf, newToken, raiseOn, reviseRules, type ChainWorld, type Cluster } from "./extra-approval-chain-fixtures.js";
import { ContractorRepository } from "../src/index.js";
import { decideV1, latestDecisionOf, orderRevisionOf, priceV2, reviseV2 } from "./extra-price-v2-fixtures.js";
import { testActorContext } from "./tenant-context-test-utils.js";

let c: Cluster, w: ChainWorld, repo: ExtraApprovalRepository, identity: Pool;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string }) => e.code ?? e.message ?? String(e));
const as = async (m: AuthenticatedMembership) => testActorContext(c.admin, await w.ctx, m);
const surveyor = () => w.members.surveyor.member, sup = () => w.members.supervisor.member, sup2 = () => w.supervisor2.member, client = () => w.members.client_approver.member;
const q = async (sql: string, args: unknown[] = []) => (await c.admin.query(sql, args)).rows;
const flags = async (jobId: string, extraId: string, bindingId: string) =>
  (await q("SELECT app.xa_entitlement_flags($1,$2,$3,$4) f", [w.p.tenantId, jobId, extraId, bindingId]))[0].f as string[];
const outcome = async (requestId: string) => (await q("SELECT kind,actor_kind,by_rule FROM app.extra_approval_outcome WHERE request_id=$1", [requestId]))[0] ?? null;
const facts = async (requestId: string) => q("SELECT step_index,step_role FROM app.extra_approval_step_fact WHERE request_id=$1 ORDER BY step_index", [requestId]);

/** Revise the contract so new jobs carry this inclusion rule (or none), and these approval rules. */
async function contract(inclusion: "yes" | "no" | "unknown" | null, rules: unknown = demoRules) {
  const contracts = await new ContractorRepository(c.runtime).query(w.p, { version: "contractor-query.v1", tenantId: w.p.tenantId, resource: "contracts" });
  const { inclusionRule: _old, ...document } = contracts.contracts.filter(x => x.client_id === w.demo.clientId).at(-1)!.document as Record<string, unknown>;
  await command(c, w, { kind: "contract.revise", clientId: w.demo.clientId, contractId: w.demo.contractId, rules,
    document: { ...document, reference: `S2A ${randomUUID()}`.slice(0, 40), ...(inclusion ? { inclusionRule: { ratesIncludeAncillaries: inclusion, clause: "Fictional clause 4.2" } } : {}) } });
}
/** A new job whose order (with two lines) uses the latest contract version. Returns its number so a later import can revise the order. */
async function job() {
  const n = w.nextOrder++;
  await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, n)]) });
  const jobId = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND reference=$2", [w.p.tenantId, `WO-DEMO-${String(n).padStart(3, "0")}`]))[0]?.job_id as string | undefined
    ?? (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1", [w.p.tenantId]))[0].job_id as string;
  return { n, jobId };
}
async function newOrderRevision(n: number) {
  await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
    csv: demoFile([demoRow(w.demo, n, { expectedRevision: 1, dueOn: "2026-10-29" })]) });
}
const submit = async (jobId: string, extraId: string) =>
  repo.submitExtra(await as(sup()), sup(), { version: "submit-extra.v1", commandId: randomUUID(), jobId, extraId });
const revisionOf = (jobId: string) => orderRevisionOf(c, jobId);
const shown = async (i: { jobId: string; extraId: string; bindingId: string }) => ({ ...i, workOrderRevisionId: await revisionOf(i.jobId), expectedDecisionNumber: await latestDecisionOf(c, i.extraId) });
const decide = async (i: { jobId: string; extraId: string; bindingId: string; workOrderRevisionId?: string; expectedDecisionNumber?: number }, outcome: Parameters<typeof decideV1>[1] = "additional", by = surveyor(), reason = "not_on_order") =>
  repo.decideEntitlement(await as(by), by, decideV1({ ...await shown(i), ...(i.workOrderRevisionId ? { workOrderRevisionId: i.workOrderRevisionId } : {}),
    ...(i.expectedDecisionNumber !== undefined ? { expectedDecisionNumber: i.expectedDecisionNumber } : {}) }, outcome, reason));
/** A free-text extra, quoted by the surveyor and submitted: flagged no_rate_code and manual_price. */
async function quoted(net: number, jobId?: string) {
  const j = jobId ?? (await job()).jobId, extraId = await raiseOn(c, w, j);
  const priced = await repo.priceExtra(await as(surveyor()), surveyor(), priceV2({ commandId: randomUUID(), jobId: j, extraId, netPence: net }));
  const s = await submit(j, extraId);
  return { jobId: j, extraId, bindingId: String(priced.bindingId), requestId: String(s.requestId), hash: String(s.revisionHash), net, result: s };
}

beforeAll(async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  c = await cluster(); w = await chainWorld(c); repo = new ExtraApprovalRepository(c.runtime);
  await c.admin.query("ALTER ROLE jobguard_identity LOGIN PASSWORD 'synthetic'");
  identity = new Pool({ ...c.config, database: c.admin.options.database, user: "jobguard_identity", max: 2 });
}, 300_000);
afterAll(async () => { await identity?.end(); await c?.close(); vi.unstubAllEnvs(); });

/** The customer portal path: issue a link with a sign-in digest, redeem it, then approve and read through the identity routines with that link session
 * (identity.extra_customer_approval / identity.extra_customer_entitlement, exactly what the customer HTTP handler calls). */
async function clientLink(s: { jobId: string; requestId: string; hash: string; net: number }) {
  const actor = client().membershipId, recipient = await emailOf(c, w, actor);
  const signin = randomUUID().replaceAll("-", "").repeat(2), session = randomUUID().replaceAll("-", "").repeat(2);
  await repo.issueClientApproval(await as(surveyor()), surveyor(), { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
    approverMembershipId: actor, recipient, linkToken: newToken(), signinDigest: signin, expiresAt: new Date(Date.now() + 3600_000) });
  await identity.query("SELECT identity.extra_customer_use($1,$2,$3,$4,$5,'redeem')", [w.p.tenantId, s.jobId, actor, signin, session]);
  const call = (fn: string, input: Record<string, unknown>) => identity.query(`SELECT identity.${fn}($1,$2,$3,$4,$5::jsonb) r`,
    [w.p.tenantId, s.jobId, actor, session, { version: "extra-customer.v1", jobId: s.jobId, requestId: s.requestId, ...input }]).then(r => r.rows[0].r);
  return {
    approve: () => call("extra_customer_approval", { action: "decide", commandId: randomUUID(), revisionHash: s.hash, netPence: s.net, decision: "approve" }),
    entitlement: () => call("extra_customer_entitlement", { action: "entitlement" }),
  };
}

describe("the contract's inclusion rule", () => {
  it("is optional, validated by the database and the core schema, and a version without it reads as unknown", async () => {
    await contract(null);
    const { jobId } = await job(), extraId = await raiseOn(c, w, jobId);
    const priced = await repo.priceExtra(await as(surveyor()), surveyor(), priceV2({ commandId: randomUUID(), jobId, extraId, netPence: 1000 }));
    expect(await flags(jobId, extraId, String(priced.bindingId))).toContain("ancillary_rule");
    const base = (await q("SELECT document FROM app.client_contract_version WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1", [w.p.tenantId]))[0].document;
    const valid = async (d: unknown) => (await q("SELECT app.valid_client_contract($1::jsonb) ok", [JSON.stringify(d)]))[0].ok as boolean;
    expect(await valid(base)).toBe(true);
    expect(await valid({ ...base, inclusionRule: { ratesIncludeAncillaries: "no" } })).toBe(true);
    expect(await valid({ ...base, inclusionRule: { ratesIncludeAncillaries: "yes", clause: "x".repeat(1000) } })).toBe(true);
    for (const bad of [{ ratesIncludeAncillaries: "maybe" }, { ratesIncludeAncillaries: "no", clause: "" }, { ratesIncludeAncillaries: "no", clause: "   " },
      { ratesIncludeAncillaries: "no", clause: "x".repeat(1001) }, { ratesIncludeAncillaries: "no", extra: 1 }, {}, "no", null])
      expect(await valid({ ...base, inclusionRule: bad }), JSON.stringify(bad)).toBe(false);
    expect(await valid({ ...base, other: 1 })).toBe(false);
  });
});

describe("flags", () => {
  it("raises each flag by its own condition and nothing for a coded new item under a no-ancillaries contract", async () => {
    await contract("no");
    // Coded capture of an item not on the order (CLEAR-GUTTER): server_sor binding at submission, coverage new, contract says no.
    const a = await job(), op = w.members.operative.member;
    const coded = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "CLEAR-GUTTER", quantity: "2", note: "Fictional gutter" });
    const codedSubmit = await submit(a.jobId, coded.variationId);
    const codedBinding = (await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [codedSubmit.requestId]))[0].binding_id as string;
    expect(await flags(a.jobId, coded.variationId, codedBinding)).toEqual([]);
    // With no flag the rules apply as before: the first contractor step is accepted without a decision.
    await repo.approveExtraStep(await as(sup()), sup(), approveInput({ jobId: a.jobId, requestId: String(codedSubmit.requestId), hash: String(codedSubmit.revisionHash), net: Number(codedSubmit.netPence) }, 0));
    // Coded capture of an item already on the order, claimed above it: excess_over_order only.
    const b = await job();
    const door = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: b.jobId, sorCode: "REPAIR-DOOR", quantity: "3", note: "Fictional doors" });
    const doorSubmit = await submit(b.jobId, door.variationId);
    const doorBinding = (await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [doorSubmit.requestId]))[0].binding_id as string;
    expect(await flags(b.jobId, door.variationId, doorBinding)).toEqual(["excess_over_order"]);
    // Free text, quoted: no_rate_code and manual_price; still no ancillary_rule under "no".
    const free = await quoted(1000);
    expect(await flags(free.jobId, free.extraId, free.bindingId)).toEqual(["no_rate_code", "manual_price"]);
    // Free text priced against a rate code by the surveyor: no_rate_code only (a v2 server_sor basis is not manual).
    const c2 = await job(), extraId = await raiseOn(c, w, c2.jobId);
    const sorPriced = await repo.priceExtra(await as(surveyor()), surveyor(), { version: "price-extra.v2", commandId: randomUUID(), jobId: c2.jobId, extraId, basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "1" } });
    expect(await flags(c2.jobId, extraId, String(sorPriced.bindingId))).toEqual(["no_rate_code"]);
    // Contract says yes, or says nothing: ancillary_rule once the order has a line.
    for (const rule of ["yes", "unknown"] as const) {
      await contract(rule);
      const x = await quoted(1000);
      expect(await flags(x.jobId, x.extraId, x.bindingId)).toEqual(["no_rate_code", "manual_price", "ancillary_rule"]);
    }
  });
});

describe("an unflagged extra (coded new item, contract says no)", () => {
  beforeAll(async () => { await contract("no"); }, 120_000);
  const coded = async (quantity: string) => {
    const a = await job(), op = w.members.operative.member;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "CLEAR-GUTTER", quantity, note: "Fictional gutter" });
    const r = await submit(a.jobId, x.variationId);
    const bindingId = (await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [r.requestId]))[0].binding_id as string;
    expect(await flags(a.jobId, x.variationId, bindingId)).toEqual([]);
    return { n: a.n, jobId: a.jobId, extraId: x.variationId, bindingId, requestId: String(r.requestId), hash: String(r.revisionHash), net: Number(r.netPence) };
  };

  it("is blocked by a current included or unclear decision, though it has no flag; additional unblocks it again", async () => {
    for (const o of ["included_in_order", "included_in_rate", "unclear"] as const) {
      const s = await coded("2");
      await decide(s, o, surveyor(), o === "unclear" ? "needs_client_instruction" : "same_as_ordered_item");
      expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0))), o).toBe("ENTITLEMENT_UNDECIDED");
      if (o === "unclear") {
        await decide(s, "additional");
        await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
        expect(await outcome(s.requestId)).toMatchObject({ kind: "approved" });
      }
    }
  });

  it("keeps the hold after an order import: a stale decision needs a fresh one, even with no flag", async () => {
    const s = await coded("2");
    await decide(s, "included_in_rate", surveyor(), "ancillary_to_ordered_item");
    // A due-date-only import makes a new order revision; the decision is no longer valid but its hold stays.
    await newOrderRevision(s.n);
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
    await decide(s, "additional");
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
    expect(await outcome(s.requestId)).toMatchObject({ kind: "approved" });
  });

  it("is held once an import adds the same item to the order, and no decision clears the old amount: it must be priced again", async () => {
    const s = await coded("10");
    // The client's next import instructs 6 of the same work (CLEAR-GUTTER). The extra's price still claims all 10 against the old order.
    const importLines = async (n: number) => new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, n, { expectedRevision: 1, lines: [...(demoRow(w.demo, n).lines as unknown[]), { clientLineReference: "L3", sorCode: "CLEAR-GUTTER", quantity: "6" }] })]) });
    await importLines(s.n);
    expect(await flags(s.jobId, s.extraId, s.bindingId)).toEqual(["order_revised"]);
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
    // Even a truthful "additional, quantity exceeds the order" does not let the old net (10 metres) through.
    await decide(s, "additional", surveyor(), "quantity_exceeds_order");
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
    // Rejection stays open; the corrected price measures only the 4-metre balance beyond the new order, and is decided and approved on its own.
    await repo.rejectExtra(await as(sup()), sup(), { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
    const revised = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId,
      basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "10" }, reason: "response_to_rejection", answersRequestId: s.requestId });
    expect(revised).toMatchObject({ basis: { pricedQuantity: "4", instructedQuantity: "6", claimedQuantity: "10" } });
    expect(Number(revised.netPence)).toBeLessThan(s.net);
    const next = { ...s, bindingId: String(revised.bindingId), requestId: String(revised.requestId), hash: String(revised.revisionHash), net: Number(revised.netPence) };
    expect(await flags(s.jobId, s.extraId, next.bindingId)).toEqual(["excess_over_order"]);
    await decide(next, "additional", surveyor(), "quantity_exceeds_order");
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(next, 0));
    expect(await facts(next.requestId)).toHaveLength(1);
  });

  it("does not let a rules-only request approve a price made against an older order; the surveyor corrects the held request and the balance is approved", async () => {
    await contract("no", { ...structuredClone(demoRules), bands: [{ upToPence: null, steps: [] }] });
    const a = await job(), op = w.members.operative.member;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "CLEAR-GUTTER", quantity: "10", note: "Fictional gutter" });
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, a.n, { expectedRevision: 1, lines: [...(demoRow(w.demo, a.n).lines as unknown[]), { clientLineReference: "L3", sorCode: "CLEAR-GUTTER", quantity: "6" }] })]) });
    const r = await submit(a.jobId, x.variationId);
    expect(r).toMatchObject({ state: "awaiting_approval", entitlementHeld: true });
    const held = String(r.requestId), s = { jobId: a.jobId, extraId: x.variationId, bindingId: String((await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [held]))[0].binding_id) };
    expect(await decide(s, "additional", surveyor(), "quantity_exceeds_order")).toMatchObject({ ruleStepRecorded: false, state: "awaiting_approval" });
    expect(await facts(held)).toEqual([]); expect(await outcome(held)).toBeNull();
    // A held contract-rule step has no rejection: the surveyor corrects the pending request itself. response_to_rejection is still refused.
    const body = (reason: string, workOrderRevisionId?: string) => ({ version: "revise-extra.v2", commandId: randomUUID(), jobId: a.jobId, extraId: x.variationId,
      basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "10" }, reason, answersRequestId: held, ...(workOrderRevisionId ? { workOrderRevisionId } : {}) });
    expect(await code(repo.reviseExtra(await as(surveyor()), surveyor(), body("response_to_rejection")))).toBe("INVALID_TRANSITION");
    // A correction names the order revision the surveyor measured against: none is refused, an older one is stale.
    expect(await code(repo.reviseExtra(await as(surveyor()), surveyor(), body("quantity_corrected")))).toBe("INVALID_COMMAND");
    const older = (await q(`SELECT r.id FROM app.work_order w JOIN app.work_order_revision r ON(r.tenant_id,r.work_order_id)=(w.tenant_id,w.id) WHERE w.job_id=$1 AND r.revision=1`, [a.jobId]))[0]!.id as string;
    expect(await code(repo.reviseExtra(await as(surveyor()), surveyor(), body("quantity_corrected", older)))).toBe("STALE_REVISION");
    const revised = await repo.reviseExtra(await as(surveyor()), surveyor(), body("quantity_corrected", await revisionOf(a.jobId)));
    expect(revised).toMatchObject({ supersededRequestId: held, entitlementHeld: true, basis: { pricedQuantity: "4", instructedQuantity: "6", claimedQuantity: "10" } });
    // The origin and its evidence are unchanged; the new binding is judged on its own flag and decided; the rule step then approves the balance.
    const next = { jobId: a.jobId, extraId: x.variationId, bindingId: String(revised.bindingId) };
    expect(await flags(a.jobId, x.variationId, next.bindingId)).toEqual(["excess_over_order"]);
    expect(await decide(next, "additional", surveyor(), "quantity_exceeds_order")).toMatchObject({ ruleStepRecorded: true, state: "approved", requestId: String(revised.requestId) });
    expect(await outcome(String(revised.requestId))).toMatchObject({ kind: "approved", by_rule: true });
    expect(await outcome(held)).toBeNull();
    await contract("no");
  });

  it("needs only a fresh decision after a due-date-only import when the price would not change (capture-time and v2 rate-code prices)", async () => {
    // REPAIR-DOOR is on every demo order (1 instructed): a claim of 3 prices the 2 above it.
    const a = await job(), op = w.members.operative.member;
    const captured = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "REPAIR-DOOR", quantity: "3", note: "Fictional doors" });
    const cr = await submit(a.jobId, captured.variationId);
    const cs = { n: a.n, jobId: a.jobId, extraId: captured.variationId, bindingId: String((await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [cr.requestId]))[0].binding_id),
      requestId: String(cr.requestId), hash: String(cr.revisionHash), net: Number(cr.netPence) };
    const b = await job(), extraId = await raiseOn(c, w, b.jobId);
    const priced = await repo.priceExtra(await as(surveyor()), surveyor(), { version: "price-extra.v2", commandId: randomUUID(), jobId: b.jobId, extraId, basis: { kind: "server_sor", sorCode: "REPAIR-DOOR", claimedQuantity: "3" } });
    const vr = await submit(b.jobId, extraId);
    const vs = { n: b.n, jobId: b.jobId, extraId, bindingId: String(priced.bindingId), requestId: String(vr.requestId), hash: String(vr.revisionHash), net: Number(vr.netPence) };
    for (const s of [cs, vs]) {
      await decide(s, "additional", surveyor(), "quantity_exceeds_order");
      await newOrderRevision(s.n);
      expect(await flags(s.jobId, s.extraId, s.bindingId)).toEqual(expect.arrayContaining(["excess_over_order", "order_revised"]));
      expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
      await decide(s, "additional", surveyor(), "quantity_exceeds_order");
      await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
      expect(await facts(s.requestId)).toHaveLength(1);
    }
  });

  it("measures a capture-time price against the one order line it claimed, not every line with the same code", async () => {
    // Two REPAIR-DOOR lines (2 and 4). The operative claims 5 against the first line: the extra is the 3 beyond it.
    const n = w.nextOrder++, lines = [{ clientLineReference: "L1", sorCode: "REPAIR-DOOR", quantity: "2" }, { clientLineReference: "L3", sorCode: "REPAIR-DOOR", quantity: "4" }];
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, n, { lines })]) });
    const jobId = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND reference=$2", [w.p.tenantId, `WO-DEMO-${String(n).padStart(4, "0")}`]))[0]!.job_id as string;
    const lineOf = async (ref: string) => (await q(`SELECT l.scope_item_id FROM app.work_order w JOIN app.work_order_current k ON(k.tenant_id,k.work_order_id)=(w.tenant_id,w.id)
      JOIN app.work_order_line l ON(l.tenant_id,l.revision_id)=(k.tenant_id,k.revision_id) WHERE w.job_id=$1 AND l.client_line_reference=$2`, [jobId, ref]))[0]!.scope_item_id as string;
    const op = w.members.operative.member;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId, sorCode: "REPAIR-DOOR", quantity: "5", orderLineScopeItemId: await lineOf("L1"), note: "Fictional doors" });
    const r = await submit(jobId, x.variationId);
    const s = { n, jobId, extraId: x.variationId, bindingId: String((await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [r.requestId]))[0].binding_id),
      requestId: String(r.requestId), hash: String(r.revisionHash), net: Number(r.netPence) };
    await decide(s, "additional", surveyor(), "quantity_exceeds_order");
    // A due-date-only import keeps both lines: the price would not change, so a fresh decision is all it needs.
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, n, { lines, expectedRevision: 1, dueOn: "2026-10-29" })]) });
    expect(await q("SELECT app.xa_entitlement_needs_reprice($1,$2,$3,$4) v", [w.p.tenantId, jobId, s.extraId, s.bindingId])).toEqual([{ v: false }]);
    await decide(s, "additional", surveyor(), "quantity_exceeds_order");
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
    expect(await facts(s.requestId)).toHaveLength(1);
    // The claimed line raised to 5 covers the claim: now the price must be made again, whatever the other line says.
    const t = await job(), y = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: t.jobId, sorCode: "REPAIR-DOOR", quantity: "3", note: "Fictional doors" });
    const ry = await submit(t.jobId, y.variationId), by = String((await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [ry.requestId]))[0].binding_id);
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, t.n, { expectedRevision: 1, lines: [{ clientLineReference: "L1", sorCode: "REPAIR-DOOR", quantity: "3" }, ...(demoRow(w.demo, t.n).lines as unknown[]).slice(1)] })]) });
    expect(await q("SELECT app.xa_entitlement_needs_reprice($1,$2,$3,$4) v", [w.p.tenantId, t.jobId, y.variationId, by])).toEqual([{ v: true }]);
    // Two same-code lines (2 and 4), a claim of 10 against the first; the first is raised to 3. The correction prices the 7 beyond that line, not 3.
    const m = w.nextOrder++;
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, m, { lines })]) });
    const mJob = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND reference=$2", [w.p.tenantId, `WO-DEMO-${String(m).padStart(4, "0")}`]))[0]!.job_id as string;
    const mLine = (await q(`SELECT l.scope_item_id FROM app.work_order w JOIN app.work_order_current k ON(k.tenant_id,k.work_order_id)=(w.tenant_id,w.id)
      JOIN app.work_order_line l ON(l.tenant_id,l.revision_id)=(k.tenant_id,k.revision_id) WHERE w.job_id=$1 AND l.client_line_reference='L1'`, [mJob]))[0]!.scope_item_id as string;
    const z = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: mJob, sorCode: "REPAIR-DOOR", quantity: "10", orderLineScopeItemId: mLine, note: "Fictional doors" });
    const rz = await submit(mJob, z.variationId);
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, m, { expectedRevision: 1, lines: [{ ...lines[0]!, quantity: "3" }, lines[1]!] })]) });
    const corrected = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: mJob, extraId: z.variationId,
      basis: { kind: "server_sor", sorCode: "REPAIR-DOOR", claimedQuantity: "10" }, reason: "quantity_corrected", answersRequestId: String(rz.requestId), workOrderRevisionId: await revisionOf(mJob) });
    expect(corrected).toMatchObject({ supersededRequestId: String(rz.requestId), basis: { instructedQuantity: "3", claimedQuantity: "10", pricedQuantity: "7" } });
  });

  it("holds a rate-code price when the rate list now measures the same code in another unit, even at the same net", async () => {
    // A later rate list (from 15 October) sells REPAIR-DOOR in packs at the same pence per unit: the same number now means different work.
    const later = await new SorRepository(c.runtime).importVersion(w.p, { version: "sor-version-import.v1", environment: "synthetic_demo", commandId: randomUUID(), scheduleId: w.demo.scheduleId,
      reference: `Fictional later rates ${randomUUID()}`.slice(0, 60), effectiveFrom: "2026-10-15",
      items: demoSorItems.map(i => ({ code: i.code, description: i.description, unit: i.code === "REPAIR-DOOR" ? "pack of ten" : i.unit, rate: { pence: i.ratePence, currency: "GBP" } })) });
    const contracts = await new ContractorRepository(c.runtime).query(w.p, { version: "contractor-query.v1", tenantId: w.p.tenantId, resource: "contracts" });
    const latest = contracts.contracts.filter(x => x.client_id === w.demo.clientId).at(-1)!, document = latest.document as Record<string, unknown>;
    await command(c, w, { kind: "contract.revise", clientId: w.demo.clientId, contractId: w.demo.contractId, rules: latest.rules ?? demoRules,
      document: { ...document, sorVersionIds: [w.demo.sorVersionId, later.versionId], reference: `S2A ${randomUUID()}`.slice(0, 40) } });
    try {
      const a = await job(), op = w.members.operative.member;
      const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "REPAIR-DOOR", quantity: "3", note: "Fictional doors" });
      const r = await submit(a.jobId, x.variationId);
      const s = { n: a.n, jobId: a.jobId, extraId: x.variationId, bindingId: String((await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [r.requestId]))[0].binding_id),
        requestId: String(r.requestId), hash: String(r.revisionHash), net: Number(r.netPence) };
      await decide(s, "additional", surveyor(), "quantity_exceeds_order");
      // Reissued on 20 October: the same lines are now priced from the later list, in packs.
      await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, a.n, { expectedRevision: 1, issuedOn: "2026-10-20" })]) });
      const cur = (await q(`SELECT r.sor_version_id FROM app.work_order w JOIN app.work_order_current k ON(k.tenant_id,k.work_order_id)=(w.tenant_id,w.id)
        JOIN app.work_order_revision r ON(r.tenant_id,r.id)=(k.tenant_id,k.revision_id) WHERE w.job_id=$1`, [a.jobId]))[0]!.sor_version_id;
      expect(cur).toBe(later.versionId);
      expect(await q("SELECT app.xa_entitlement_needs_reprice($1,$2,$3,$4) v", [w.p.tenantId, a.jobId, s.extraId, s.bindingId])).toEqual([{ v: true }]);
      await decide(s, "additional", surveyor(), "quantity_exceeds_order");
      expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
      // The surveyor re-measures in packs. The total is the same, but it is a new measurement against the current list: it replaces the held request.
      const fixed = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: a.jobId, extraId: s.extraId,
        basis: { kind: "server_sor", sorCode: "REPAIR-DOOR", claimedQuantity: "3" }, reason: "quantity_corrected", answersRequestId: s.requestId, workOrderRevisionId: await revisionOf(a.jobId) });
      expect(fixed).toMatchObject({ supersededRequestId: s.requestId, basis: { unit: "pack of ten" } });
      expect(Number(fixed.netPence)).toBe(s.net);
      const next = { ...s, bindingId: String(fixed.bindingId), requestId: String(fixed.requestId), hash: String(fixed.revisionHash), net: Number(fixed.netPence) };
      await decide(next, "additional", surveyor(), "quantity_exceeds_order");
      await repo.approveExtraStep(await as(sup()), sup(), approveInput(next, 0));
      expect(await facts(next.requestId)).toHaveLength(1);
    } finally {
      await command(c, w, { kind: "contract.revise", clientId: w.demo.clientId, contractId: w.demo.contractId, rules: latest.rules ?? demoRules,
        document: { ...document, sorVersionIds: [w.demo.sorVersionId], reference: `S2A ${randomUUID()}`.slice(0, 40) } });
    }
  });

  it("holds the client's approval after an import changes the amount, and passes it after a due-date-only import (redeemed link)", async () => {
    const steps = async (s: Awaited<ReturnType<typeof coded>>) => {
      await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
      await repo.approveExtraStep(await as(sup2()), sup2(), approveInput(s, 1));
    };
    // Changed amount: 300 claimed, the import instructs 200 of the same code; a fresh additional cannot release the old net to the client.
    const a = await coded("300");
    await steps(a);
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, a.n, { expectedRevision: 1, lines: [...(demoRow(w.demo, a.n).lines as unknown[]), { clientLineReference: "L3", sorCode: "CLEAR-GUTTER", quantity: "200" }] })]) });
    await decide(a, "additional", surveyor(), "quantity_exceeds_order");
    expect(await (await clientLink(a)).approve().then(() => "ok", (e: Error) => e.message)).toBe("ENTITLEMENT_UNDECIDED");
    expect(await outcome(a.requestId)).toBeNull();
    // Unchanged amount: a due-date-only import and a fresh decision; the client path reads the current revision and rate, so it is not held.
    const b = await coded("300");
    await steps(b);
    await newOrderRevision(b.n);
    await decide(b, "additional");
    await (await clientLink(b)).approve();
    expect(await outcome(b.requestId)).toMatchObject({ kind: "approved", actor_kind: "client_approver" });
  });

  it("holds a rate-code price once the order is cancelled, even when the cancellation keeps the lines and rates", async () => {
    const s = await coded("2");
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, s.n, { expectedRevision: 1, status: "cancelled" })]) });
    await decide(s, "additional");
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
    expect(await outcome(s.requestId)).toBeNull();
  });

  it("keeps an unclear hold through rejection and a quantity correction, even when the corrected price falls in a rules-only band", async () => {
    // Up to 500p needs no person; above it a supervisor. CLEAR-GUTTER is 350p a metre, so 2 metres needs the supervisor and 1 metre does not.
    await contract("no", { ...structuredClone(demoRules), bands: [{ upToPence: 500, steps: [] }, { upToPence: null, steps: [demoRules.bands[0]!.steps[0]!] }] });
    const s = await coded("2");
    await decide(s, "unclear", surveyor(), "needs_client_instruction");
    await repo.rejectExtra(await as(sup()), sup(), { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
    const revised = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId,
      basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "1" }, reason: "response_to_rejection", answersRequestId: s.requestId });
    const next = { ...s, bindingId: String(revised.bindingId), requestId: String(revised.requestId), hash: String(revised.revisionHash), net: Number(revised.netPence) };
    // The new binding has no flag of its own, but the unclear hold carries over: repricing does not approve it by rule.
    expect(await flags(s.jobId, s.extraId, next.bindingId)).toEqual([]);
    expect(revised).toMatchObject({ entitlementHeld: true }); expect(revised.state).not.toBe("approved");
    expect(await outcome(next.requestId)).toBeNull();
    // A fresh decision on the new binding records the held rule step and approves.
    expect(await decide(next)).toMatchObject({ ruleStepRecorded: true, state: "approved" });
    expect(await outcome(next.requestId)).toMatchObject({ kind: "approved", by_rule: true });
    // An earlier additional is never a hold: the same correction after an additional decision is judged by its own flags and approved by rule.
    const t = await coded("2");
    await decide(t, "additional");
    await repo.rejectExtra(await as(sup()), sup(), { ...approveInput(t, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
    const auto = await repo.reviseExtra(await as(surveyor()), surveyor(), { version: "revise-extra.v2", commandId: randomUUID(), jobId: t.jobId, extraId: t.extraId,
      basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "1" }, reason: "response_to_rejection", answersRequestId: t.requestId });
    expect(auto).toMatchObject({ state: "approved" });
    await contract("no");
  });

  it("passes the client's approval with no decision: the client path reads the same contract rule and basis as the contractor's", async () => {
    const s = await coded("300");
    expect(s.net).toBeGreaterThan(100000);
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
    await repo.approveExtraStep(await as(sup2()), sup2(), approveInput(s, 1));
    const link = await clientLink(s);
    expect((await link.entitlement()).decision).toEqual({ status: "none" });
    await link.approve();
    expect(await outcome(s.requestId)).toMatchObject({ kind: "approved", actor_kind: "client_approver" });
  });
});

describe("the decision", () => {
  beforeAll(async () => { await contract("unknown"); }, 120_000);

  it("binds to the exact binding, order revision, contract version and flags; replays and conflicts on its receipt; stores the rationale only in the tenant table", async () => {
    const s = await quoted(1000), input = decideV1(await shown(s), "additional", "not_on_order", "Fictional: new gutter run, not on the order");
    const d = await repo.decideEntitlement(await as(surveyor()), surveyor(), input);
    expect(d).toMatchObject({ extraId: s.extraId, bindingId: s.bindingId, outcome: "additional", reasonCode: "not_on_order", decisionNumber: 1,
      flags: ["no_rate_code", "manual_price", "ancillary_rule"], ruleStepRecorded: false, state: "awaiting_approval" });
    const [row] = await q("SELECT d.*,w.contract_version_id wo_contract,cur.revision_id wo_current FROM app.extra_entitlement_decision d JOIN app.work_order w ON w.id=d.work_order_id JOIN app.work_order_current cur ON cur.work_order_id=w.id WHERE d.id=$1", [d.decisionId]);
    expect(row).toMatchObject({ binding_id: s.bindingId, contract_version_id: row.wo_contract, work_order_revision_id: row.wo_current, rationale: input.rationale, actor_membership_id: surveyor().membershipId });
    const audit = await q("SELECT payload::text p FROM app.audit_event WHERE event_type='contractor.extra.entitlement_decided' AND subject_ref=$1", [s.extraId]);
    expect(audit).toHaveLength(1); expect(audit[0].p).not.toContain("new gutter run"); expect(audit[0].p).toContain(row.rationale_sha256);
    const count = async () => (await q("SELECT count(*)::int n FROM app.extra_entitlement_decision WHERE tenant_id=$1", [w.p.tenantId]))[0].n;
    const before = await count();
    expect(await repo.decideEntitlement(await as(surveyor()), surveyor(), input)).toEqual(d);
    for (const changed of [{ rationale: "Fictional: changed" }, { outcome: "unclear" }, { reasonCode: "separate_visit" }, { workOrderRevisionId: randomUUID() }, { expectedDecisionNumber: 7 }])
      expect(await code(repo.decideEntitlement(await as(surveyor()), surveyor(), { ...input, ...changed }))).toBe("COMMAND_CONFLICT");
    expect(await count()).toBe(before);
    // Immutable.
    expect(await code(c.admin.query("UPDATE app.extra_entitlement_decision SET outcome='unclear' WHERE id=$1", [d.decisionId]))).not.toBe("ok");
  });

  it("refuses a draft that has not seen the latest decision, so an old draft never overturns a newer hold", async () => {
    // Two surveyor screens show the same held request with no decision yet.
    const s = await quoted(1000), seen = await shown(s);
    expect(seen.expectedDecisionNumber).toBe(0);
    await repo.decideEntitlement(await as(surveyor()), surveyor(), decideV1(seen, "included_in_rate", "ancillary_to_ordered_item"));
    expect(await code(repo.decideEntitlement(await as(surveyor()), surveyor(), decideV1(seen, "additional")))).toBe("STALE_REVISION");
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
    expect((await q("SELECT outcome FROM app.extra_entitlement_decision WHERE variation_id=$1 ORDER BY decision_number", [s.extraId])).map(r => r.outcome)).toEqual(["included_in_rate"]);
  });

  it("a retried command returns its original receipt and leaves a newer decision current", async () => {
    const s = await quoted(1000), first = decideV1(await shown(s), "additional");
    const saved = await repo.decideEntitlement(await as(surveyor()), surveyor(), first);
    // The response was lost; another surveyor records unclear; the screen retries the same command.
    await decide(s, "unclear", surveyor(), "needs_client_instruction");
    expect(await repo.decideEntitlement(await as(surveyor()), surveyor(), first)).toEqual(saved);
    expect((await q("SELECT outcome FROM app.extra_entitlement_decision WHERE variation_id=$1 ORDER BY decision_number", [s.extraId])).map(r => r.outcome)).toEqual(["additional", "unclear"]);
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
  });

  it("refuses non-surveyors, malformed bodies, unknown and stale bindings, decided requests and other states", async () => {
    const s = await quoted(1000);
    expect(await code(decide(s, "additional", sup()))).toBe("PERMISSION_DENIED");
    expect(await code(decide(s, "additional", client()))).toBe("PERMISSION_DENIED");
    for (const bad of [{ outcome: "extra" }, { reasonCode: "because" }, { rationale: "" }, { rationale: "   " }, { rationale: "x".repeat(501) }, { bindingId: "nope" }, { workOrderRevisionId: "nope" }, { workOrderRevisionId: undefined }, { expectedDecisionNumber: -1 }, { expectedDecisionNumber: 1.5 }, { expectedDecisionNumber: undefined }, { flags: [] }])
      expect(await code(repo.decideEntitlement(await as(surveyor()), surveyor(), { ...decideV1(await shown(s)), ...bad })), JSON.stringify(bad)).toBe("INVALID_COMMAND");
    expect(await code(decide({ ...s, bindingId: randomUUID() }))).toBe("NOT_FOUND");
    // A new price revision makes the old binding stale.
    await repo.rejectExtra(await as(sup()), sup(), { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
    const revised = await repo.reviseExtra(await as(surveyor()), surveyor(), await reviseV2(c, { commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, netPence: 900 }));
    expect(await code(decide(s))).toBe("STALE_REVISION");
    await decide({ ...s, bindingId: String(revised.bindingId) });
    // Approved: REQUEST_DECIDED. Withdrawn: INVALID_TRANSITION.
    await repo.approveExtraStep(await as(sup()), sup(), approveInput({ ...s, requestId: String(revised.requestId), hash: String(revised.revisionHash), net: 900 }, 0));
    expect(await outcome(String(revised.requestId))).toMatchObject({ kind: "approved" });
    expect(await code(decide({ ...s, bindingId: String(revised.bindingId) }))).toBe("REQUEST_DECIDED");
    const x = await quoted(1000);
    await repo.withdrawExtra(await as(sup()), sup(), { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: x.jobId, extraId: x.extraId, reasonCode: "not_done" });
    expect(await code(decide(x))).toBe("INVALID_TRANSITION");
  });
});

describe("the guard on every approval path", () => {
  beforeAll(async () => { await contract("unknown"); }, 120_000);

  it("refuses a contractor step until a valid additional decision; included and unclear never unblock; submit, reject and withdraw stay open", async () => {
    const s = await quoted(40000);
    expect(s.result).toMatchObject({ state: "awaiting_approval" });
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
    for (const o of ["included_in_order", "included_in_rate", "unclear"] as const) {
      await decide(s, o, surveyor(), o === "unclear" ? "needs_client_instruction" : "same_as_ordered_item");
      expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0))), o).toBe("ENTITLEMENT_UNDECIDED");
    }
    // The latest decision counts: additional after unclear unblocks.
    await decide(s, "additional");
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
    expect(await outcome(s.requestId)).toMatchObject({ kind: "approved" });
    // A direct writer is refused by the trigger too.
    const t = await quoted(40000);
    const direct = await c.admin.query(`INSERT INTO app.extra_approval_outcome(tenant_id,id,job_id,variation_id,request_id,kind,actor_kind,actor_membership_id,by_rule,command_id)
      SELECT tenant_id,gen_random_uuid(),job_id,variation_id,id,'approved','member',$2,false,gen_random_uuid() FROM app.extra_approval_request WHERE id=$1`, [t.requestId, sup().membershipId])
      .then(() => "ok", (e: { code?: string; message?: string }) => `${e.code}:${e.message}`);
    expect(direct).toBe("23514:ENTITLEMENT_UNDECIDED");
    // Rejection and withdrawal stay available while undecided; an included decision is followed by withdrawal with its reason.
    await repo.rejectExtra(await as(sup()), sup(), { ...approveInput(t, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
    expect(await outcome(t.requestId)).toMatchObject({ kind: "rejected" });
    const u = await quoted(40000);
    await decide(u, "included_in_rate", surveyor(), "ancillary_to_ordered_item");
    await repo.withdrawExtra(await as(sup()), sup(), { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: u.jobId, extraId: u.extraId, reasonCode: "included_in_rate" });
    expect(await outcome(u.requestId)).toMatchObject({ kind: "withdrawn" });
  });

  it("needs a fresh decision after a new order revision; a screen may pre-fill, the server never carries it over", async () => {
    const j = await job(), s = await quoted(40000, j.jobId);
    const shown = await revisionOf(j.jobId);
    await decide(s);
    await newOrderRevision(j.n);
    // A screen still showing the old order revision is refused, so it cannot authorise the newer order.
    expect(await code(decide({ ...s, workOrderRevisionId: shown }))).toBe("STALE_REVISION");
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).toBe("ENTITLEMENT_UNDECIDED");
    const again = await decide(s);
    expect(again.decisionNumber).toBe(2);
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
  });

  it("refuses the client's approval until decided, then the client approves", async () => {
    const s = await quoted(150000);
    // The client step is checked on its own: take the company steps under an additional decision, then supersede it with an unclear one.
    await decide(s, "additional");
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
    await repo.approveExtraStep(await as(sup2()), sup2(), approveInput(s, 1));
    await decide(s, "unclear", surveyor(), "needs_client_instruction");
    // Through the client's own link session: the projection names the unclear decision (never its rationale), the approval is held,
    // and the refusal leaves the link usable.
    const link = await clientLink(s);
    const view = await link.entitlement();
    expect(view.decision).toEqual({ status: "recorded", outcome: "unclear", reasonCode: "needs_client_instruction" });
    expect(JSON.stringify(view)).not.toContain("Fictional: the work is not on the order");
    expect(await link.approve().then(() => "ok", (e: { code?: string; message?: string }) => `${e.code}:${e.message}`)).toBe("23514:ENTITLEMENT_UNDECIDED");
    expect(await outcome(s.requestId)).toBeNull();
    await decide(s, "additional");
    expect((await link.entitlement()).decision).toEqual({ status: "recorded", outcome: "additional", reasonCode: "not_on_order" });
    await link.approve();
    expect(await outcome(s.requestId)).toMatchObject({ kind: "approved", actor_kind: "client_approver" });
  });
});

describe("a rules-only contract", () => {
  const rulesOnly = (client: unknown) => ({ version: "approval-rules.v1", proceedLimit: { pence: 25000, currency: "GBP" }, bands: [{ upToPence: null, steps: [] }],
    clientApproval: client, evidence: { photosRequired: true, residentConfirmationRequired: false } });

  it("holds the rule step of a flagged extra; an additional decision records it and approves; included or unclear never do", async () => {
    await contract("unknown", rulesOnly({ kind: "none" }));
    const s = await quoted(1000);
    expect(s.result).toMatchObject({ state: "awaiting_approval", entitlementHeld: true });
    expect(await facts(s.requestId)).toEqual([]); expect(await outcome(s.requestId)).toBeNull();
    expect((await decide(s, "unclear", surveyor(), "needs_client_instruction")).ruleStepRecorded).toBe(false);
    expect(await facts(s.requestId)).toEqual([]);
    const d = await decide(s);
    expect(d).toMatchObject({ ruleStepRecorded: true, state: "approved", requestId: s.requestId });
    expect(await facts(s.requestId)).toEqual([expect.objectContaining({ step_index: 0, step_role: "contract_rule" })]);
    expect(await outcome(s.requestId)).toMatchObject({ kind: "approved", by_rule: true });
    // Unflagged: auto-approved as before, with no hold.
    await contract("no", rulesOnly({ kind: "none" }));
    const a = await job(), op = w.members.operative.member;
    const coded = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "CLEAR-GUTTER", quantity: "2", note: "Fictional gutter" });
    const auto = await submit(a.jobId, coded.variationId);
    expect(auto).toMatchObject({ state: "approved" }); expect(auto.entitlementHeld).toBeUndefined();
  });

  it("with a client step: the decision records only the rule step and the client step stays pending", async () => {
    await contract("unknown", rulesOnly({ kind: "threshold", abovePence: 500, beforeWorkAbovePence: 100000, timeLimitMinutes: 2880 }));
    const s = await quoted(1000);
    expect(s.result).toMatchObject({ entitlementHeld: true });
    expect(await decide(s)).toMatchObject({ ruleStepRecorded: true, state: "awaiting_approval" });
    expect(await facts(s.requestId)).toHaveLength(1); expect(await outcome(s.requestId)).toBeNull();
  });

  it("late pricing of a submitted extra is held too, and a withdrawn request is never revived", async () => {
    await contract("unknown", rulesOnly({ kind: "none" }));
    const { jobId } = await job(), extraId = await raiseOn(c, w, jobId);
    await submit(jobId, extraId);
    const late = await repo.priceExtra(await as(surveyor()), surveyor(), priceV2({ commandId: randomUUID(), jobId, extraId, netPence: 1000 }));
    expect(late).toMatchObject({ state: "awaiting_approval", entitlementHeld: true });
    await repo.withdrawExtra(await as(sup()), sup(), { version: "withdraw-extra.v1", commandId: randomUUID(), jobId, extraId, reasonCode: "not_done" });
    expect(await code(decide({ jobId, extraId, bindingId: String(late.bindingId) }))).toBe("INVALID_TRANSITION");
    const requestId = String(late.requestId);
    expect(await facts(requestId)).toEqual([]); expect(await outcome(requestId)).toMatchObject({ kind: "withdrawn" });
  });
});

describe("what does not change", () => {
  it("a decision writes only its own row, receipt and audit event", async () => {
    await contract("unknown", demoRules);
    await reviseRules(c, w, demoRules);
    const s = await quoted(40000);
    const tables = ["variation", "variation_revision", "extra_origin", "extra_approval_request", "extra_approval_step_fact", "extra_approval_outcome", "extra_event",
      "extra_duplicate_disposition", "extra_pricing_basis", "extra_approval_revision_binding"];
    const snap = async () => Object.fromEntries(await Promise.all(tables.map(async t => [t, (await q(`SELECT count(*)::int n FROM app.${t} WHERE tenant_id=$1`, [w.p.tenantId]))[0].n])));
    const before = await snap();
    await decide(s);
    expect(await snap()).toEqual(before);
  });
});
