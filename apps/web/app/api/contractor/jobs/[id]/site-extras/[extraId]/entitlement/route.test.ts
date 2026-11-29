import { afterEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ decide: vi.fn(), pool: vi.fn(() => ({})) }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "11111111-1111-4111-8111-111111111111" }) }) }));
vi.mock("../../../../../../../lib/synthetic-server", () => ({ syntheticPool: h.pool }));
vi.mock("@jobguard/api/workspace", async original => ({ ...await original<typeof import("@jobguard/api/workspace")>(), ExtraPricingApplication: class { decide = h.decide; } }));
import { POST } from "./route";
// EP-CC-S2a: the entitlement decision adapter (docs/contracts/extra-entitlement-v1.md). Made-up ids only.
const id = "11111111-1111-4111-8111-111111111111", principal = { version: "contractor-principal.v1", sessionId: id };
const decide = { version: "decide-extra-entitlement.v1", commandId: id, bindingId: id, workOrderRevisionId: id, expectedDecisionNumber: 0, outcome: "additional", reasonCode: "not_on_order", rationale: "Fictional: separate room" };
const context = { params: Promise.resolve({ id, extraId: id }) };
const request = (raw: unknown, origin = "http://localhost:3000") => new Request(`http://localhost:3000/api/contractor/jobs/${id}/site-extras/${id}/entitlement`, { method: "POST", headers: { "content-type": "application/json", origin }, body: typeof raw === "string" ? raw : JSON.stringify(raw) });
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

it("refuses an untrusted origin, non-synthetic mode and malformed JSON before constructing the application", async () => {
 const untrusted = await POST(request(decide, "https://evil.invalid"), context);
 expect(untrusted.status).toBe(403); expect(await untrusted.json()).toEqual({ version: "extra-pricing-error.v1", code: "ORIGIN_FORBIDDEN" });
 vi.stubEnv("JOBGUARD_ENV", "production_billing");
 expect((await POST(request(decide), context)).status).toBe(403);
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 expect((await POST(request("{"), context)).status).toBe(422);
 expect(h.pool).not.toHaveBeenCalled(); expect(h.decide).not.toHaveBeenCalled();
});
it("passes the cookie principal, path ids and body through, uncached, and returns the database's answer", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 h.decide.mockResolvedValue({ outcome: "additional", ruleStepRecorded: true, state: "approved" });
 const decided = await POST(request(decide), context);
 expect(decided.status).toBe(201); expect(decided.headers.get("cache-control")).toBe("no-store");
 expect(await decided.json()).toEqual({ outcome: "additional", ruleStepRecorded: true, state: "approved" });
 expect(h.decide).toHaveBeenCalledWith(principal, id, id, decide);
});
it("maps refusals to closed codes and statuses and never leaks database text", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 const { ExtraApprovalError } = await import("@jobguard/db");
 h.decide.mockRejectedValueOnce(new ExtraApprovalError("REQUEST_DECIDED"));
 const decided = await POST(request(decide), context);
 expect(decided.status).toBe(409); expect(await decided.json()).toEqual({ version: "extra-pricing-error.v1", code: "REQUEST_DECIDED" });
 h.decide.mockRejectedValueOnce(new ExtraApprovalError("STALE_REVISION"));
 expect((await POST(request(decide), context)).status).toBe(409);
 h.decide.mockRejectedValueOnce(new ExtraApprovalError("PERMISSION_DENIED"));
 expect((await POST(request(decide), context)).status).toBe(403);
 h.decide.mockRejectedValueOnce(Object.assign(new Error("permission denied for table extra_entitlement_decision"), { code: "42501" }));
 const leaked = await POST(request(decide), context);
 expect(leaked.status).toBe(503); expect(JSON.stringify(await leaked.json())).not.toContain("extra_entitlement_decision");
});
