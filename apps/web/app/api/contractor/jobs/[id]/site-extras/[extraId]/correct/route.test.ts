import { afterEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ correct: vi.fn(), pool: vi.fn(() => ({})) }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "11111111-1111-4111-8111-111111111111" }) }) }));
vi.mock("../../../../../../../lib/synthetic-server", () => ({ syntheticPool: h.pool }));
vi.mock("@jobguard/api/workspace", async original => ({ ...await original<typeof import("@jobguard/api/workspace")>(), ExtraPricingApplication: class { correct = h.correct; } }));
import { POST } from "./route";
// #1158: the held-price correction adapter (docs/contracts/extra-entitlement-v1.md section 10). Made-up ids only.
const id = "11111111-1111-4111-8111-111111111111", principal = { version: "contractor-principal.v1", sessionId: id };
const decide = { version: "correct-held-extra.v1", commandId: id, answersRequestId: id, workOrderRevisionId: id, basis: { kind: "server_sor", sorCode: "CLEAR-GUTTER", claimedQuantity: "10" }, reason: "quantity_corrected" };
const context = { params: Promise.resolve({ id, extraId: id }) };
const request = (raw: unknown, origin = "http://localhost:3000") => new Request(`http://localhost:3000/api/contractor/jobs/${id}/site-extras/${id}/correct`, { method: "POST", headers: { "content-type": "application/json", origin }, body: typeof raw === "string" ? raw : JSON.stringify(raw) });
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

it("refuses an untrusted origin, non-synthetic mode and malformed JSON before constructing the application", async () => {
 const untrusted = await POST(request(decide, "https://evil.invalid"), context);
 expect(untrusted.status).toBe(403); expect(await untrusted.json()).toEqual({ version: "extra-pricing-error.v1", code: "ORIGIN_FORBIDDEN" });
 vi.stubEnv("JOBGUARD_ENV", "production_billing");
 expect((await POST(request(decide), context)).status).toBe(403);
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 expect((await POST(request("{"), context)).status).toBe(422);
 expect(h.pool).not.toHaveBeenCalled(); expect(h.correct).not.toHaveBeenCalled();
});
it("passes the cookie principal, path ids and body through, uncached, and returns the database's answer", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 h.correct.mockResolvedValue({ requestId: id, state: "awaiting_approval", supersededRequestId: id });
 const decided = await POST(request(decide), context);
 expect(decided.status).toBe(201); expect(decided.headers.get("cache-control")).toBe("no-store");
 expect(await decided.json()).toEqual({ requestId: id, state: "awaiting_approval", supersededRequestId: id });
 expect(h.correct).toHaveBeenCalledWith(principal, id, id, decide);
});
it("maps refusals to closed codes and statuses and never leaks database text", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 const { ExtraApprovalError } = await import("@jobguard/db");
 h.correct.mockRejectedValueOnce(new ExtraApprovalError("INVALID_TRANSITION"));
 const decided = await POST(request(decide), context);
 expect(decided.status).toBe(409); expect(await decided.json()).toEqual({ version: "extra-pricing-error.v1", code: "INVALID_TRANSITION" });
 h.correct.mockRejectedValueOnce(new ExtraApprovalError("STALE_REVISION"));
 expect((await POST(request(decide), context)).status).toBe(409);
 h.correct.mockRejectedValueOnce(new ExtraApprovalError("PERMISSION_DENIED"));
 expect((await POST(request(decide), context)).status).toBe(403);
 h.correct.mockRejectedValueOnce(Object.assign(new Error("permission denied for table extra_price_measurement"), { code: "42501" }));
 const leaked = await POST(request(decide), context);
 expect(leaked.status).toBe(503); expect(JSON.stringify(await leaked.json())).not.toContain("extra_price_measurement");
});
