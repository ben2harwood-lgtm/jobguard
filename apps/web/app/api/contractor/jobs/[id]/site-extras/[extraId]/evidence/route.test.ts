import { afterEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ evidence: vi.fn(), pool: vi.fn(() => ({})) }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "11111111-1111-4111-8111-111111111111" }) }) }));
vi.mock("../../../../../../../lib/synthetic-server", () => ({ syntheticPool: h.pool }));
vi.mock("@jobguard/api/workspace", async original => ({ ...await original<typeof import("@jobguard/api/workspace")>(), ExtraPricingApplication: class { evidence = h.evidence; } }));
import { GET } from "./route";
// EP-CC-S2b: the requests' evidence lists (docs/contracts/extra-entitlement-v1.md). Made-up ids only.
const id = "11111111-1111-4111-8111-111111111111", principal = { version: "contractor-principal.v1", sessionId: id };
const context = { params: Promise.resolve({ id, extraId: id }) };
const request = () => new Request(`http://localhost:3000/api/contractor/jobs/${id}/site-extras/${id}/evidence`);
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

it("refuses non-synthetic mode before constructing the application", async () => {
 vi.stubEnv("JOBGUARD_ENV", "production_billing");
 expect((await GET(request(), context)).status).toBe(403);
 expect(h.pool).not.toHaveBeenCalled(); expect(h.evidence).not.toHaveBeenCalled();
});
it("passes the cookie principal and path ids, uncached, and maps refusals to closed codes", async () => {
 vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
 const read = { version: "extra-request-evidence.v1", extraId: id, requests: [{ requestId: id, requestRevision: 1, evidence: { status: "not_recorded" } }] };
 h.evidence.mockResolvedValue(read);
 const ok = await GET(request(), context);
 expect(ok.status).toBe(200); expect(ok.headers.get("cache-control")).toBe("no-store"); expect(await ok.json()).toEqual(read);
 expect(h.evidence).toHaveBeenCalledWith(principal, id, id);
 const { ExtraApprovalError } = await import("@jobguard/db");
 h.evidence.mockRejectedValueOnce(new ExtraApprovalError("PERMISSION_DENIED"));
 expect((await GET(request(), context)).status).toBe(403);
 h.evidence.mockRejectedValueOnce(Object.assign(new Error("permission denied for table extra_request_evidence"), { code: "42501" }));
 const leaked = await GET(request(), context);
 expect(leaked.status).toBe(503); expect(JSON.stringify(await leaked.json())).not.toContain("extra_request_evidence");
});
