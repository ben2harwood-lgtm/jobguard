// #1158: correct a held pending price (docs/contracts/extra-entitlement-v1.md section 10) on real PostgreSQL 16. Made-up data only.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ExtraApprovalRepository, SiteExtraRepository, SorRepository, WorkOrderRepository, demoFile, demoRow, demoSorItems, northsideExtras, type AuthenticatedMembership } from "../src/index.js";
import { approveInput, chainWorld, cluster, command, demoRules, emailOf, newToken, raiseOn, reviseRules, type ChainWorld, type Cluster } from "./extra-approval-chain-fixtures.js";
import { ContractorRepository } from "../src/index.js";
import { decideV1, latestDecisionOf, orderRevisionOf, priceV2 } from "./extra-price-v2-fixtures.js";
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


const lineOf = async (jobId: string, ref: string) => (await q(`SELECT l.scope_item_id FROM app.work_order w JOIN app.work_order_current k ON(k.tenant_id,k.work_order_id)=(w.tenant_id,w.id)
  JOIN app.work_order_line l ON(l.tenant_id,l.revision_id)=(k.tenant_id,k.revision_id) WHERE w.job_id=$1 AND l.client_line_reference=$2`, [jobId, ref]))[0]!.scope_item_id as string;
const bindingOf = async (requestId: string) => String((await q("SELECT binding_id FROM app.extra_approval_request WHERE id=$1", [requestId]))[0].binding_id);
const needsReprice = async (s: { jobId: string; extraId: string; bindingId: string }) =>
  (await q("SELECT app.xa_entitlement_needs_reprice($1,$2,$3,$4) v", [w.p.tenantId, s.jobId, s.extraId, s.bindingId]))[0].v as boolean;
/** A captured gutter claim of `quantity` on a job, submitted; then the client's import instructs `instructed` of the same code (a new line L3). */
const gutterLines = (n: number, instructed: string) => [...(demoRow(w.demo, n).lines as unknown[]), { clientLineReference: "L3", sorCode: "CLEAR-GUTTER", quantity: instructed }];
/** With importFirst the import lands between capture and submission, so the submitted request is held from the start (a rules-only band cannot approve it). */
async function heldGutter(quantity: string, instructed: string, importFirst = false) {
  const a = await job(), op = w.members.operative.member;
  const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "CLEAR-GUTTER", quantity, note: "Fictional gutter" });
  const imported = () => new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
    csv: demoFile([demoRow(w.demo, a.n, { expectedRevision: 1, lines: gutterLines(a.n, instructed) })]) });
  if (importFirst) await imported();
  const r = await submit(a.jobId, x.variationId);
  if (!importFirst) await imported();
  const s = { n: a.n, jobId: a.jobId, extraId: x.variationId, bindingId: await bindingOf(String(r.requestId)), requestId: String(r.requestId), hash: String(r.revisionHash), net: Number(r.netPence), result: r };
  expect(await needsReprice(s)).toBe(true);
  return s;
}
const correction = async (s: { jobId: string; extraId: string; requestId: string }, over: Record<string, unknown> = {}) => ({
  version: "correct-held-extra.v1", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, answersRequestId: s.requestId, workOrderRevisionId: await revisionOf(s.jobId),
  basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "10" }, reason: "quantity_corrected", ...over });
const correct = async (input: Record<string, unknown>, by = surveyor()) => repo.correctHeldExtra(await as(by), by, input);
const next = (s: { n: number; jobId: string; extraId: string }, r: Record<string, unknown>) =>
  ({ n: s.n, jobId: s.jobId, extraId: s.extraId, bindingId: String(r.bindingId), requestId: String(r.requestId), hash: String(r.revisionHash), net: Number(r.netPence) });

describe("correcting a held pending price (#1158)", () => {
  beforeAll(async () => { await contract("no"); }, 120_000);

  it("prices a pending held request again against the current order, supersedes it, and the new request is decided and approved on its own", async () => {
    const s = await heldGutter("10", "6");
    // #1186: the surveyor's practice list row carries the hold, which is what shows the correction control.
    const row = async () => (await northsideExtras(c.runtime, surveyor(), "surveyor", await as(surveyor()))).find(x => x.extraId === s.extraId);
    expect(await row()).toMatchObject({ requestId: s.requestId, needsReprice: true });
    const r = await correct(await correction(s));
    expect(await row()).toMatchObject({ requestId: String(r.requestId), needsReprice: false });
    expect(r).toMatchObject({ supersededRequestId: s.requestId, closedLinkIds: [], basis: { coverage: "excess", instructedQuantity: "6", claimedQuantity: "10", pricedQuantity: "4", reason: "quantity_corrected", answersRequestId: s.requestId } });
    expect(Number(r.netPence)).toBeLessThan(s.net);
    const n = next(s, r);
    expect(n.requestId).not.toBe(s.requestId);
    expect(await needsReprice(n)).toBe(false);
    // The superseded request can no longer be approved; the new one follows the ordinary decision and approval path.
    expect(await code(repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0)))).not.toBe("ok");
    expect(await outcome(n.requestId)).toBeNull();
    await decide(n, "additional", surveyor(), "quantity_exceeds_order");
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(n, 0));
    expect(await facts(n.requestId)).toHaveLength(1);
    // The basis row is the v2 revision shape, answering the superseded request.
    expect(await q("SELECT command_version,revision_reason,answers_request_id FROM app.extra_pricing_basis WHERE binding_id=$1", [n.bindingId]))
      .toEqual([{ command_version: "revise-extra.v2", revision_reason: "quantity_corrected", answers_request_id: s.requestId }]);
  });

  it("withdraws only the request on screen: a stale tab naming the superseded request withdraws nothing, and the replacement stays pending (#1186 round 6 P1, 0791)", async () => {
    const s = await heldGutter("10", "6");
    const r2 = String((await correct(await correction(s))).requestId);
    const withdraw = async (extraId: string, jobId: string, requestId: string | null, commandId = randomUUID(), by = sup()) =>
      repo.withdrawExtra(await as(by), by, { version: "withdraw-extra.v1", commandId, jobId, extraId, reasonCode: "not_done", requestId });
    // Tab two still shows the first request.
    expect(await code(withdraw(s.extraId, s.jobId, s.requestId))).toBe("STALE_REVISION");
    expect(await outcome(r2)).toBeNull();
    expect(await q("SELECT kind FROM app.extra_approval_outcome WHERE request_id=$1", [s.requestId])).toEqual([]);
    // Naming the replacement withdraws it; a replay returns the same result, and the same command with another request conflicts.
    const cmd = randomUUID(), done = await withdraw(s.extraId, s.jobId, r2, cmd);
    expect(done).toMatchObject({ state: "withdrawn", requestId: r2 });
    expect(await withdraw(s.extraId, s.jobId, r2, cmd)).toEqual(done);
    expect(await code(withdraw(s.extraId, s.jobId, s.requestId, cmd))).toBe("COMMAND_CONFLICT");
    expect(await outcome(r2)).toMatchObject({ kind: "withdrawn" });
    // A screen that saw no request yet (a logged extra) names none; once the extra is submitted, naming none is stale too.
    const a = await job();
    const logged = await raiseOn(c, w, a.jobId), other = await raiseOn(c, w, a.jobId);
    await repo.priceExtra(await as(surveyor()), surveyor(), { version: "price-extra.v2", commandId: randomUUID(), jobId: a.jobId, extraId: other, basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "3" } });
    await submit(a.jobId, other);
    expect(await code(withdraw(other, a.jobId, null))).toBe("STALE_REVISION");
    // Desktop review P1-1: a logged extra (no request) is withdrawn on its own event, and the command replays.
    const lc = randomUUID(), gone = await withdraw(logged, a.jobId, null, lc);
    expect(gone).toMatchObject({ state: "withdrawn", requestId: null });
    expect(await withdraw(logged, a.jobId, null, lc)).toEqual(gone);
    expect(await q("SELECT kind,reason_code FROM app.extra_event WHERE variation_id=$1 AND kind='withdrawn'", [logged])).toEqual([{ kind: "withdrawn", reason_code: "not_done" }]);
  });

  it("a tab showing a request since replaced and approved is STALE_REVISION, not ALREADY_DECIDED, so the screen reloads (desktop review P2-4, 0791)", async () => {
    const s = await heldGutter("10", "6");
    const n = next(s, await correct(await correction(s)));
    await decide(n, "additional", surveyor(), "quantity_exceeds_order");
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(n, 0));
    expect(await code(repo.withdrawExtra(await as(sup()), sup(), { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, reasonCode: "not_done", requestId: s.requestId }))).toBe("STALE_REVISION");
    expect(await code(repo.withdrawExtra(await as(sup()), sup(), { version: "withdraw-extra.v1", commandId: randomUUID(), jobId: s.jobId, extraId: s.extraId, reasonCode: "not_done", requestId: n.requestId }))).toBe("ALREADY_DECIDED");
  });

  it("replays its receipt and conflicts on a reused command id with another body", async () => {
    const s = await heldGutter("10", "6"), input = await correction(s);
    const first = await correct(input);
    expect(await correct(input)).toEqual(first);
    const other = await heldGutter("10", "6");
    expect(await code(correct({ ...(await correction(other)), commandId: input.commandId }))).toBe("COMMAND_CONFLICT");
  });

  it("allows the same net: a rules-only held request corrected at an unchanged amount", async () => {
    await contract("no", { ...structuredClone(demoRules), bands: [{ upToPence: null, steps: [] }] });
    try {
      const s = await heldGutter("10", "6", true);
      expect(s.result).toMatchObject({ state: "awaiting_approval", entitlementHeld: true });
      // A surveyor quotation at the old net is a new measurement too.
      const r = await correct(await correction(s, { basis: { kind: "surveyor_quoted", netPence: s.net, method: "quotation", note: "Fictional requote at the same total" }, reason: "pricing_error" }));
      expect(Number(r.netPence)).toBe(s.net);
      expect(r.supersededRequestId).toBe(s.requestId);
    } finally { await contract("no"); }
  });

  it("answers a rejected held request, including with response_to_rejection", async () => {
    const s = await heldGutter("10", "6");
    await repo.rejectExtra(await as(sup()), sup(), { ...approveInput(s, 0), version: "reject-extra.v1", reasonCode: "price_not_agreed" });
    const r = await correct(await correction(s, { reason: "response_to_rejection" }));
    expect(r.supersededRequestId).toBeUndefined();
    expect(r).toMatchObject({ basis: { pricedQuantity: "4", answersRequestId: s.requestId } });
  });

  it("refuses stale requests and order revisions, prices that need no correction, the wrong reason, non-surveyors and malformed bodies", async () => {
    const s = await heldGutter("10", "6");
    const oldRevision = await revisionOf(s.jobId);
    expect(await code(correct(await correction(s, { answersRequestId: randomUUID() })))).toBe("STALE_REVISION");
    expect(await code(correct(await correction(s, { reason: "response_to_rejection" })))).toBe("INVALID_TRANSITION");
    expect(await code(correct(await correction(s), sup()))).toBe("PERMISSION_DENIED");
    expect(await code(correct({ ...(await correction(s)), basis: undefined }))).toBe("BASIS_REQUIRED");
    expect(await code(correct({ ...(await correction(s)), netPence: 100 }))).toBe("INVALID_COMMAND");
    expect(await code(correct(await correction(s, { basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "6" } })))).toBe("ALREADY_ON_ORDER");
    // A due-date-only import after the surveyor looked: the order revision on screen is stale.
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, s.n, { expectedRevision: 2, dueOn: "2026-10-29", lines: gutterLines(s.n, "6") })]) });
    expect(await revisionOf(s.jobId)).not.toBe(oldRevision);
    expect(await code(correct(await correction(s, { workOrderRevisionId: oldRevision })))).toBe("STALE_REVISION");
    // An unheld price is revised or withdrawn, not corrected.
    const a = await job(), op = w.members.operative.member;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "CLEAR-GUTTER", quantity: "2", note: "Fictional gutter" });
    const ur = await submit(a.jobId, x.variationId);
    expect(await code(correct(await correction({ jobId: a.jobId, extraId: x.variationId, requestId: String(ur.requestId) })))).toBe("INVALID_TRANSITION");
    // Another tenant's extra id on this job reads as not found.
    expect(await code(correct(await correction({ ...s, extraId: randomUUID() })))).toBe("NOT_FOUND");
  });

  it("closes the superseded request's unused client links and cancels their sends, so the old amount cannot be approved by link", async () => {
    // Both contractor steps pass before the import; a client link is issued; then the import instructs 200 of the 300 claimed.
    const a = await job(), op = w.members.operative.member;
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId: a.jobId, sorCode: "CLEAR-GUTTER", quantity: "300", note: "Fictional gutter" });
    const sr = await submit(a.jobId, x.variationId);
    const s = { n: a.n, jobId: a.jobId, extraId: x.variationId, bindingId: await bindingOf(String(sr.requestId)), requestId: String(sr.requestId), hash: String(sr.revisionHash), net: Number(sr.netPence) };
    await repo.approveExtraStep(await as(sup()), sup(), approveInput(s, 0));
    await repo.approveExtraStep(await as(sup2()), sup2(), approveInput(s, 1));
    const issued = await repo.issueClientApproval(await as(surveyor()), surveyor(), { version: "issue-client-approval.v1", commandId: randomUUID(), jobId: s.jobId, requestId: s.requestId,
      approverMembershipId: client().membershipId, recipient: await emailOf(c, w, client().membershipId), linkToken: newToken(), expiresAt: new Date(Date.now() + 3600_000) });
    const linkId = String(issued.linkId);
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, a.n, { expectedRevision: 1, lines: gutterLines(a.n, "200") })]) });
    expect(await needsReprice(s)).toBe(true);
    const r = await correct(await correction(s, { basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "300" } }));
    expect(r).toMatchObject({ supersededRequestId: s.requestId, closedLinkIds: [linkId], basis: { pricedQuantity: "100" } });
    expect(await q("SELECT kind FROM app.extra_client_link_closure WHERE link_id=$1", [linkId])).toEqual([{ kind: "replaced" }]);
    expect(await q(`SELECT o.status FROM app.action_outbox o JOIN app.extra_client_link k ON(k.tenant_id,k.outbox_action_id)=(o.tenant_id,o.id) WHERE k.id=$1`, [linkId])).toEqual([{ status: "cancelled" }]);
    // The new request starts again at the first step.
    expect(await outcome(String(r.requestId))).toBeNull();
    expect(await facts(String(r.requestId))).toEqual([]);
  });

  it("measures a capture-time line price against that same line again, and an earlier price with no line against every line", async () => {
    // Two REPAIR-DOOR lines (2 and 4). The operative claims 5 against L1: 3 beyond it. The import raises L1 to 3: priced again, against L1 only (2 beyond).
    const n = w.nextOrder++, lines = [{ clientLineReference: "L1", sorCode: "REPAIR-DOOR", quantity: "2" }, { clientLineReference: "L3", sorCode: "REPAIR-DOOR", quantity: "4" }];
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, n, { lines })]) });
    const jobId = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND reference=$2", [w.p.tenantId, `WO-DEMO-${String(n).padStart(4, "0")}`]))[0]!.job_id as string;
    const op = w.members.operative.member, l1 = await lineOf(jobId, "L1");
    const x = await new SiteExtraRepository(c.runtime).logSorSiteExtra(await as(op), op, { commandId: randomUUID(), jobId, sorCode: "REPAIR-DOOR", quantity: "5", orderLineScopeItemId: l1, note: "Fictional doors" });
    const sr = await submit(jobId, x.variationId);
    const s = { n, jobId, extraId: x.variationId, bindingId: await bindingOf(String(sr.requestId)), requestId: String(sr.requestId) };
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, n, { expectedRevision: 1, lines: [{ ...lines[0]!, quantity: "3" }, lines[1]!] })]) });
    expect(await needsReprice(s)).toBe(true);
    // #1186: the surveyor's row names the bound line (L1, now instructing 3), so the screen asks for L1's measure, not the job total.
    const row = async (extraId: string) => (await northsideExtras(c.runtime, surveyor(), "surveyor", await as(surveyor()))).find(e => e.extraId === extraId);
    expect((await row(s.extraId))?.measuredLine).toEqual({ code: "REPAIR-DOOR", quantity: "3", reference: "L1", position: 0 });
    const door = { kind: "server_sor", sorCode: "REPAIR-DOOR", claimedQuantity: "5" };
    const r = await correct(await correction(s, { basis: door }));
    expect(r).toMatchObject({ basis: { instructedQuantity: "3", pricedQuantity: "2", measuredScopeItemId: l1 } });
    const c1 = { ...s, bindingId: String(r.bindingId), requestId: String(r.requestId) };
    expect(await q("SELECT scope_item_id FROM app.extra_price_measurement WHERE binding_id=$1", [c1.bindingId])).toEqual([{ scope_item_id: l1 }]);
    expect(await needsReprice(c1)).toBe(false);
    expect((await row(s.extraId))?.measuredLine).toMatchObject({ reference: "L1", quantity: "3" });
    // The other line changing does not touch a price measured against L1; L1 changing again does, and the next correction keeps measuring L1.
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, n, { expectedRevision: 2, lines: [{ ...lines[0]!, quantity: "3" }, { ...lines[1]!, quantity: "1" }] })]) });
    expect(await needsReprice(c1)).toBe(false);
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, n, { expectedRevision: 3, lines: [{ ...lines[0]!, quantity: "4" }, { ...lines[1]!, quantity: "1" }] })]) });
    expect(await needsReprice(c1)).toBe(true);
    expect(await correct(await correction(c1, { basis: door }))).toMatchObject({ basis: { instructedQuantity: "4", pricedQuantity: "1", measuredScopeItemId: l1 } });

    // A v2 rate-code price made before 0790 has no line: it is measured against every line with the code (2 + 4), and so is its correction.
    const m = w.nextOrder++;
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv", csv: demoFile([demoRow(w.demo, m, { lines })]) });
    const job2 = (await q("SELECT job_id FROM app.work_order WHERE tenant_id=$1 AND reference=$2", [w.p.tenantId, `WO-DEMO-${String(m).padStart(4, "0")}`]))[0]!.job_id as string;
    const extraId = await raiseOn(c, w, job2);
    const priced = await repo.priceExtra(await as(surveyor()), surveyor(), { version: "price-extra.v2", commandId: randomUUID(), jobId: job2, extraId, basis: { kind: "server_sor", sorCode: "REPAIR-DOOR", claimedQuantity: "10" } });
    expect(priced).toMatchObject({ basis: { instructedQuantity: "6", pricedQuantity: "4" } });
    const pr = await submit(job2, extraId);
    await new WorkOrderRepository(c.runtime).importCsv(w.p, { commandId: randomUUID(), name: "fictional.csv", kind: "csv",
      csv: demoFile([demoRow(w.demo, m, { expectedRevision: 1, lines: [{ ...lines[0]!, quantity: "3" }, lines[1]!] })]) });
    const v = { jobId: job2, extraId, bindingId: String(priced.bindingId), requestId: String(pr.requestId) };
    expect(await needsReprice(v)).toBe(true);
    expect((await row(extraId))?.measuredLine).toBeNull();
    const vr = await correct(await correction(v, { basis: { ...door, claimedQuantity: "10" } }));
    expect(vr).toMatchObject({ basis: { instructedQuantity: "7", pricedQuantity: "3", measuredScopeItemId: null } });
    expect(await q("SELECT 1 FROM app.extra_price_measurement WHERE binding_id=$1", [String(vr.bindingId)])).toEqual([]);
  });

  it("gives a caller outside the job's scope one refusal whether the job, extra or request exists or not", async () => {
    // A same-company surveyor of another branch and a supervisor of another team: PERMISSION_DENIED for a real job and for an
    // absent one, so the answer never says which ids exist in their company. Nothing is written either way.
    const outBranch = w.otherSurveyor.member, otherTeam = w.otherSupervisor.member, absent = randomUUID();
    const s = await heldGutter("10", "6");
    for (const input of [await correction(s), { ...(await correction(s)), jobId: absent }, await correction(s, { extraId: absent }), await correction(s, { answersRequestId: absent })])
      expect(await code(correct(input, outBranch))).toBe("PERMISSION_DENIED");
    const x = await quoted(12000), shownNow = await shown(x);
    for (const at of [shownNow, { ...shownNow, jobId: absent }, { ...shownNow, extraId: absent, bindingId: absent }])
      expect(await code(repo.decideEntitlement(await as(outBranch), outBranch, decideV1(at, "additional", "not_on_order")))).toBe("PERMISSION_DENIED");
    const reject = async (over: Record<string, unknown>) => code(repo.rejectExtra(await as(otherTeam), otherTeam,
      { ...approveInput(x, 0), version: "reject-extra.v2", extraId: x.extraId, reasonCode: "insufficient_evidence", ...over }));
    for (const over of [{}, { requestId: absent }, { jobId: absent }, { extraId: absent }]) expect(await reject(over)).toBe("PERMISSION_DENIED");
    expect(await code(repo.approveExtraStep(await as(otherTeam), otherTeam, { ...approveInput(x, 0), requestId: absent }))).toBe("PERMISSION_DENIED");
    expect(await q("SELECT count(*)::int n FROM app.command_receipt WHERE actor_membership_id = ANY($1::uuid[])", [[outBranch.membershipId, otherTeam.membershipId]])).toEqual([{ n: 0 }]);
  });
});
