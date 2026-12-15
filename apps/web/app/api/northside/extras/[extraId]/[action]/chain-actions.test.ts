import { beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { isTrustedBrowserOrigin } from "../../../../contractor/origin";
const h = vi.hoisted(() => ({ actor: vi.fn(), query: vi.fn(), queue: vi.fn(), extras: vi.fn(), rates: vi.fn(), reject: vi.fn(), withdraw: vi.fn(), revise: vi.fn(), correct: vi.fn(), approve: vi.fn(), decide: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@jobguard/db", () => ({
  ExtraApprovalRepository: class { queue = h.queue; approveExtraStep = h.approve; rejectExtra = h.reject; withdrawExtra = h.withdraw; reviseExtra = h.revise; correctHeldExtra = h.correct; decideEntitlement = h.decide; },
  withTenant: async (_pool: unknown, _context: unknown, fn: (db: unknown) => unknown) => fn({ $client: { query: h.query } }),
  northsideExtras: h.extras, northsideRateCard: h.rates,
}));
vi.mock("../../../../../lib/northside-server", () => ({
  DemoError: class extends Error { constructor(readonly code: string, readonly status: number) { super(code); } },
  demoActor: h.actor, demoContext: async () => tenant,
  bodyOf: (r: Request) => r.json(),
  parseDemoBody: (schema: z.ZodType, raw: unknown) => { const p = schema.safeParse(raw); if (!p.success) throw { code: "INVALID_COMMAND", status: 422 }; return p.data; },
  requireOrigin: (r: Request) => { if (!isTrustedBrowserOrigin(r, { NODE_ENV: "test" })) throw { code: "ORIGIN_FORBIDDEN", status: 403 }; },
  json: (body: unknown) => Response.json(body),
  failure: (e: { code: string; status?: number }) => Response.json({ code: e.code }, { status: e.status ?? 409 }),
}));
import { GET, POST } from "./route";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = { tenantId: id(1) }, member = { tenantId: id(1), membershipId: id(2) };
const extra = { extraId: id(3), jobId: id(4), requestId: id(5), revisionHash: "a".repeat(64), netPence: 1000, nextStepIndex: 0 };
const binding = { requestId: extra.requestId, revisionHash: extra.revisionHash, netPence: extra.netPence, stepIndex: 0 };
const common = { version: "northside-command.v1", commandId: id(6), jobId: extra.jobId };
const params = (action: string) => ({ params: Promise.resolve({ extraId: extra.extraId, action }) });
const call = (action: string, body: object, origin = "http://localhost:3000") => POST(new Request(`http://localhost:3000/api/northside/extras/${extra.extraId}/${action}`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ ...common, ...body }) }), params(action));
beforeEach(() => {
  vi.resetAllMocks();
  h.actor.mockResolvedValue({ pool: {}, member, role: "supervisor", sessionId: id(7) });
  h.queue.mockResolvedValue([{ variation_id: extra.extraId, job_id: extra.jobId, request_id: extra.requestId, step_index: 0 }]);
  h.extras.mockResolvedValue([extra]); h.query.mockImplementation(async (sql: string) => ({ rows: sql.includes("command_receipt") ? [] : [{ allowed: true }] }));
  h.rates.mockResolvedValue([{ code: "CLEAR-VOID", ratePence: 1000 }]);
  h.reject.mockResolvedValue({ state: "rejected" }); h.withdraw.mockResolvedValue({ state: "withdrawn" }); h.revise.mockResolvedValue({ requestId: id(8), basis: { netPence: 1 } });
});
it("binds a rejection to the session, displayed revision and eligible step", async () => {
  expect((await call("reject", { ...binding, reasonCode: "not_agreed" })).status).toBe(200);
  expect(h.reject).toHaveBeenCalledWith(tenant, member, { ...common, ...binding, version: "reject-extra.v1", reasonCode: "not_agreed" });
});
it("refuses missing eligibility, stale figures and extras outside the visible job", async () => {
  expect((await call("reject", { ...binding, netPence: 1001, reasonCode: "not_agreed" })).status).toBe(409);
  h.extras.mockResolvedValue([]);
  expect((await call("reject", { ...binding, reasonCode: "not_agreed" })).status).toBe(404);
  h.queue.mockResolvedValue([]);
  expect((await call("reject", { ...binding, reasonCode: "not_agreed" })).status).toBe(403);
  expect(h.reject).not.toHaveBeenCalled();
});
it("delegates completed rejection replays and payload conflicts to the durable command", async () => {
  h.queue.mockResolvedValue([]); h.query.mockResolvedValue({ rows: [{ extra_id: extra.extraId, job_id: extra.jobId }] });
  const first = await call("reject", { ...binding, reasonCode: "not_agreed" });
  expect(await (await call("reject", { ...binding, reasonCode: "not_agreed" })).json()).toEqual(await first.json());
  h.reject.mockRejectedValueOnce({ code: "COMMAND_CONFLICT" });
  expect(await (await call("reject", { ...binding, reasonCode: "changed" })).json()).toEqual({ code: "COMMAND_CONFLICT" });
});
it.each(["owner", "operative", "client_approver"])("refuses withdrawal by %s", async role => {
  h.actor.mockResolvedValue({ pool: {}, member, role });
  expect((await call("withdraw", { reasonCode: "not_done", requestId: id(7) })).status).toBe(403); expect(h.withdraw).not.toHaveBeenCalled();
});
it.each(["supervisor", "surveyor", "commercial_manager"])("passes covered %s withdrawal and only the existing reason list", async role => {
  h.actor.mockResolvedValue({ pool: {}, member, role });
  expect((await call("withdraw", { reasonCode: "not_done", requestId: id(7) })).status).toBe(200);
  expect(h.withdraw).toHaveBeenCalledWith(tenant, member, { ...common, version: "withdraw-extra.v1", extraId: extra.extraId, reasonCode: "not_done", requestId: id(7) });
  expect((await call("withdraw", { reasonCode: "anything", requestId: id(7) })).status).toBe(422);
  // 0791: the request on screen is required; null names none (a logged extra), and is passed on as null.
  expect((await call("withdraw", { reasonCode: "not_done" })).status).toBe(422);
  expect((await call("withdraw", { reasonCode: "not_done", requestId: "not-a-uuid" })).status).toBe(422);
  expect((await call("withdraw", { reasonCode: "not_done", requestId: null })).status).toBe(200);
  expect(h.withdraw).toHaveBeenLastCalledWith(tenant, member, expect.objectContaining({ requestId: null }));
});
it.each(["tenantId", "actor", "role", "time", "netPence", "reason", "answersRequestId"])("refuses client supplied %s on revise", async field => {
  expect((await call("revise", { sorCode: "CLEAR-VOID", quantity: 2, requestId: extra.requestId, [field]: 2000 })).status).toBe(422); expect(h.revise).not.toHaveBeenCalled();
});
it("sends a revised rate-code basis answering the request the browser sent; the database prices it", async () => {
  h.actor.mockResolvedValue({ pool: {}, member, role: "surveyor" });
  let outcome: string | null = "approved";
  h.query.mockImplementation(async (sql: string) => ({ rows: sql.includes("extra_approval_outcome") ? [{ kind: outcome }] : sql.includes("command_receipt") ? [] : [{ allowed: true }] }));
  h.revise.mockResolvedValue({ requestId: id(8), basis: { pricingBasis: "server_sor", netPence: 1930 } });
  const response = await call("revise", { sorCode: "CLEAR-VOID", quantity: 2, requestId: extra.requestId });
  expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ netPence: 1930 });
  expect(h.revise).toHaveBeenCalledWith(tenant, member, { ...common, version: "revise-extra.v2", extraId: extra.extraId,
    basis: { kind: "server_sor", sorCode: "CLEAR-VOID", claimedQuantity: "2" }, reason: "quantity_corrected", answersRequestId: extra.requestId });
  expect(h.query).toHaveBeenCalledWith(expect.stringContaining("extra_approval_outcome"), [tenant.tenantId, extra.requestId, extra.jobId, extra.extraId]);
  expect(h.rates).not.toHaveBeenCalled(); expect(h.extras).not.toHaveBeenCalled();
  outcome = "rejected";
  expect((await call("revise", { sorCode: "CLEAR-VOID", quantity: 2, requestId: extra.requestId })).status).toBe(200);
  expect(h.revise).toHaveBeenLastCalledWith(tenant, member, expect.objectContaining({ reason: "response_to_rejection", answersRequestId: extra.requestId }));
  h.revise.mockClear();
  expect((await call("revise", { sorCode: "CLEAR-VOID", quantity: 2 })).status).toBe(422); // the answered request is required
  h.query.mockImplementation(async (sql: string) => ({ rows: sql.includes("extra_approval_outcome") ? [] : [{ allowed: true }] }));
  expect((await call("revise", { sorCode: "CLEAR-VOID", quantity: 2, requestId: id(9) })).status).toBe(404);
  h.query.mockResolvedValue({ rows: [{ allowed: false }] });
  expect((await call("revise", { sorCode: "CLEAR-VOID", quantity: 2, requestId: extra.requestId })).status).toBe(403);
  expect(h.revise).not.toHaveBeenCalled();
});
it("rebuilds the identical revise command when a committed revision is retried, even though the extra has moved on", async () => {
  // Review P2 (EP-CC-S1): the retry must not read the newly opened request or its (absent) outcome from current state.
  h.actor.mockResolvedValue({ pool: {}, member, role: "surveyor" });
  h.query.mockImplementation(async (sql: string) => ({ rows: sql.includes("extra_approval_outcome") ? [{ kind: "rejected" }] : sql.includes("command_receipt") ? [] : [{ allowed: true }] }));
  const stored = { requestId: id(8), basis: { pricingBasis: "server_sor", netPence: 1930 } };
  h.revise.mockResolvedValue(stored);
  const body = { sorCode: "CLEAR-VOID", quantity: 2, requestId: extra.requestId };
  const first = await call("revise", body);
  // After success the extra shows the new, undecided request; the retry must still answer the original one.
  h.extras.mockResolvedValue([{ ...extra, requestId: id(8), outcome: null }]);
  const retry = await call("revise", body);
  expect(retry.status).toBe(200); expect(await retry.json()).toEqual(await first.json());
  expect(h.revise).toHaveBeenCalledTimes(2);
  expect(h.revise.mock.calls[1]).toEqual(h.revise.mock.calls[0]);
  expect(h.revise.mock.calls[1]![2]).toMatchObject({ commandId: common.commandId, reason: "response_to_rejection", answersRequestId: extra.requestId });
});
it("rejects untrusted origins before resolving the actor", async () => {
  expect((await call("withdraw", { reasonCode: "not_done", requestId: id(7) }, "https://attacker.invalid")).status).toBe(403); expect(h.actor).not.toHaveBeenCalled();
});
it("reads revision rates only for a visible covered extra and surveyor", async () => {
  h.actor.mockResolvedValue({ pool: {}, member, role: "surveyor" });
  expect((await GET(new Request("http://localhost:3000"), params("revise"))).status).toBe(200);
  h.extras.mockResolvedValue([]); expect((await GET(new Request("http://localhost:3000"), params("revise"))).status).toBe(404);
});
it.each(["tenantId", "actorMembershipId", "role", "serverTime"])("reject and withdraw refuse forged %s", async key => {
  expect((await call("reject", { ...binding, reasonCode: "not_agreed", [key]: id(99) })).status).toBe(422);
  expect((await call("withdraw", { reasonCode: "not_done", requestId: id(7), [key]: id(99) })).status).toBe(422);
  expect(h.reject).not.toHaveBeenCalled(); expect(h.withdraw).not.toHaveBeenCalled();
});
it("requires a rejection reason and exact step, and preserves typed command refusals", async () => {
  expect((await call("reject", binding)).status).toBe(422);
  expect((await call("reject", { ...binding, stepIndex: undefined, reasonCode: "not_agreed" })).status).toBe(422);
  h.withdraw.mockRejectedValueOnce({ code: "PERMISSION_DENIED", status: 403 });
  expect((await call("withdraw", { reasonCode: "not_done", requestId: id(7) })).status).toBe(403);
  h.actor.mockResolvedValue({ pool: {}, member, role: "surveyor" });
  h.revise.mockRejectedValueOnce({ code: "NOT_FOUND", status: 404 });
  expect((await call("revise", { sorCode: "CLEAR-VOID", quantity: 2, requestId: extra.requestId })).status).toBe(404);
});

it("binds replay to the original URL extra and job rather than trusting a receipt alone", async () => {
  h.query.mockResolvedValue({ rows: [{ extra_id: id(90), job_id: extra.jobId }] });
  expect(await (await call("reject", { ...binding, reasonCode: "not_agreed" })).json()).toEqual({ code: "COMMAND_CONFLICT" });
  expect(h.reject).not.toHaveBeenCalled();
});

it("forwards a same-person approval repeat after it leaves the queue, with full binding", async () => {
  h.queue.mockResolvedValue([]);
  h.query.mockResolvedValue({ rows: [{ extra_id: extra.extraId, job_id: extra.jobId }] });
  h.approve.mockResolvedValue({ state: "approved", stepIndex: 0 });
  expect((await call("approve", binding)).status).toBe(200);
  expect(h.approve).toHaveBeenCalledWith(tenant, member, { ...common, ...binding, version: "approve-extra-step.v1" });
  h.approve.mockRejectedValueOnce({ code: "COMMAND_CONFLICT" });
  expect(await (await call("approve", { ...binding, netPence: 1001 })).json()).toEqual({ code: "COMMAND_CONFLICT" });
});
it("refuses a replay receipt bound to another URL extra", async () => {
  h.query.mockResolvedValue({ rows: [{ extra_id: id(99), job_id: extra.jobId }] });
  expect((await call("approve", binding)).status).toBe(409);
  expect(h.approve).not.toHaveBeenCalled();
});
it.each(["tenantId", "actorMembershipId", "serverTime"])("manual submit refuses forged %s", async field => {
  expect((await call("submit", { [field]: id(99) })).status).toBe(422);
});

it("checks eligibility before receipt reuse when no command ID was supplied", async () => {
  h.queue.mockResolvedValue([]);
  h.query.mockResolvedValue({ rows: [{ extra_id: id(99), job_id: extra.jobId }] });
  expect((await call("approve", { ...binding, commandId: undefined })).status).toBe(403);
  expect(h.query).not.toHaveBeenCalled();
  expect(h.extras).not.toHaveBeenCalled();
  expect(h.approve).not.toHaveBeenCalled();
});
it("rejects a stale displayed approval before checking a conflicting receipt", async () => {
  h.query.mockResolvedValue({ rows: [{ extra_id: id(99), job_id: extra.jobId }] });
  const response = await call("approve", { ...binding, netPence: 1001 });
  expect(await response.json()).toEqual({ code: "STALE_REVISION" });
  expect(h.query).not.toHaveBeenCalled();
  expect(h.approve).not.toHaveBeenCalled();
});


it("refuses an ineligible rejection without an explicit command ID before receipt lookup", async () => {
  h.queue.mockResolvedValue([]);
  h.query.mockResolvedValue({ rows: [{ extra_id: extra.extraId, job_id: extra.jobId }] });
  const response = await call("reject", { ...binding, commandId: undefined, reasonCode: "not_agreed" });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ code: "PERMISSION_DENIED" });
  expect(h.query).not.toHaveBeenCalled();
  expect(h.extras).not.toHaveBeenCalled();
  expect(h.reject).not.toHaveBeenCalled();
});
it("refuses a stale displayed rejection before receipt lookup", async () => {
  h.query.mockResolvedValue({ rows: [{ extra_id: extra.extraId, job_id: extra.jobId }] });
  const response = await call("reject", { ...binding, revisionHash: "b".repeat(64), reasonCode: "not_agreed" });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "STALE_REVISION" });
  expect(h.query).not.toHaveBeenCalled();
  expect(h.reject).not.toHaveBeenCalled();
});
it("replays a completed rejection with its original explicit command ID and result", async () => {
  h.queue.mockResolvedValue([]);
  h.query.mockResolvedValue({ rows: [{ extra_id: extra.extraId, job_id: extra.jobId }] });
  const body = { ...binding, commandId: common.commandId, reasonCode: "not_agreed" };
  const first = await call("reject", body);
  expect(first.status).toBe(200);
  const result = await first.json();
  expect(result).toEqual({ version: "northside-rejected.v1", environment: "synthetic_demo", realExternalActions: 0, result: { state: "rejected" } });
  const replay = await call("reject", body);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(result);
  expect(h.reject).toHaveBeenCalledTimes(2);
  expect(h.reject).toHaveBeenLastCalledWith(tenant, member, { ...common, ...binding, version: "reject-extra.v1", reasonCode: "not_agreed" });
  expect(h.query).toHaveBeenLastCalledWith(expect.stringContaining("r.actor_membership_id=$3 AND r.command_type='RejectExtra' AND r.status='succeeded'"), [tenant.tenantId, common.commandId, member.membershipId, binding.requestId, String(binding.stepIndex)]);
});
it.each([
  { extra_id: id(90), job_id: extra.jobId },
  { extra_id: extra.extraId, job_id: id(90) },
])("refuses a completed rejection receipt for another extra or job: %j", async receipt => {
  h.queue.mockResolvedValue([]);
  h.query.mockResolvedValue({ rows: [receipt] });
  const response = await call("reject", { ...binding, reasonCode: "not_agreed" });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "COMMAND_CONFLICT" });
  expect(h.reject).not.toHaveBeenCalled();
});

// EP-CC-S2a: the surveyor's "is this really extra?" decision passes through unchanged; the database binds it and checks the grant.
it("passes a surveyor's entitlement decision through and refuses other roles, forged fields and unknown values", async () => {
  const decision = { bindingId: id(9), workOrderRevisionId: id(8), expectedDecisionNumber: 0, outcome: "additional", reasonCode: "not_on_order", rationale: "Fictional: not on the order" };
  for (const role of ["supervisor", "commercial_manager", "operative", "owner", "client_approver"]) {
    h.actor.mockResolvedValue({ pool: {}, member, role });
    expect((await call("entitlement", decision)).status).toBe(403);
  }
  expect(h.decide).not.toHaveBeenCalled();
  h.actor.mockResolvedValue({ pool: {}, member, role: "surveyor" }); h.decide.mockResolvedValue({ outcome: "additional" });
  expect((await call("entitlement", decision)).status).toBe(200);
  expect(h.decide).toHaveBeenCalledWith(tenant, member, { ...common, version: "decide-extra-entitlement.v1", extraId: extra.extraId, ...decision });
  for (const bad of [{ outcome: "extra" }, { reasonCode: "because" }, { rationale: " " }, { rationale: "x".repeat(501) }, { bindingId: "nope" }, { workOrderRevisionId: "nope" }, { expectedDecisionNumber: -1 }, { tenantId: id(1) }, { flags: [] }])
    expect((await call("entitlement", { ...decision, ...bad })).status, JSON.stringify(bad)).toBe(422);
  expect(h.decide).toHaveBeenCalledTimes(1);
});
it("accepts included_in_rate as a withdrawal reason", async () => {
  expect((await call("withdraw", { reasonCode: "included_in_rate", requestId: id(7) })).status).toBe(200);
});

// #1158: a held price is corrected against the request and order revision on screen; the database decides whether it is held.
describe("correct", () => {
  const body = { sorCode: "CLEAR-VOID", quantityText: "10.5", requestId: extra.requestId, workOrderRevisionId: id(10), reason: "response_to_rejection" };
  it("sends the correction command for a covered surveyor; the database prices it", async () => {
    h.actor.mockResolvedValue({ pool: {}, member, role: "surveyor" });
    h.correct.mockResolvedValue({ requestId: id(8), basis: { netPence: 1930 } });
    const response = await call("correct", body);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ version: "northside-corrected.v1", netPence: 1930 });
    expect(h.correct).toHaveBeenCalledWith(tenant, member, { version: "correct-held-extra.v1", commandId: common.commandId, jobId: extra.jobId, extraId: extra.extraId,
      answersRequestId: extra.requestId, workOrderRevisionId: id(10), basis: { kind: "server_sor", sorCode: "CLEAR-VOID", claimedQuantity: "10.5" }, reason: "response_to_rejection" });
  });
  it.each(["supervisor", "commercial_manager", "operative", "client_approver"])("refuses %s", async role => {
    h.actor.mockResolvedValue({ pool: {}, member, role });
    expect((await call("correct", body)).status).toBe(403); expect(h.correct).not.toHaveBeenCalled();
  });
  it("refuses an uncovered surveyor, a missing command id, an unknown reason and client supplied money or identity", async () => {
    h.actor.mockResolvedValue({ pool: {}, member, role: "surveyor" });
    for (const bad of [{ quantityText: "0" }, { quantityText: "0.000" }, { quantityText: "1.1234567" }, { quantityText: 2 }, { quantity: 2 }, { reason: "order_revised" }, { workOrderRevisionId: "x" }, { requestId: undefined }, { netPence: 1 }, { tenantId: id(1) }, { answersRequestId: id(5) }])
      expect((await call("correct", { ...body, ...bad })).status).toBe(422);
    const { commandId: _omit, ...noCommand } = common;
    const bare = await POST(new Request(`http://localhost:3000/api/northside/extras/${extra.extraId}/correct`, { method: "POST", headers: { origin: "http://localhost:3000", "content-type": "application/json" }, body: JSON.stringify({ ...noCommand, ...body }) }), params("correct"));
    expect(bare.status).toBe(422);
    h.query.mockResolvedValue({ rows: [{ allowed: false }] });
    expect((await call("correct", body)).status).toBe(403);
    expect(h.correct).not.toHaveBeenCalled();
  });
});
