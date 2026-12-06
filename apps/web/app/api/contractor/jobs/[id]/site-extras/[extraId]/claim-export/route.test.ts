import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ session: undefined as string | undefined, context: vi.fn(), exportClaim: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => state.session ? { value: state.session } : undefined }) }));
vi.mock("../../../../../../../lib/synthetic-server", () => ({ syntheticPool: () => "pool" }));
vi.mock("@jobguard/db", async importOriginal => {
 const actual = await importOriginal<typeof import("@jobguard/db")>();
 return { ...actual, contractorSessionContext: state.context, ExtraCommercialReadRepository: class { constructor(readonly pool: string) {} claimExport = state.exportClaim; } };
});
import { ExtraCommercialReadError } from "@jobguard/core";
import { POST } from "./route";
const id = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const route = { params: Promise.resolve({ id: id(1), extraId: id(2) }) };
const get = (query = "", origin = "http://localhost:3000") => new Request(`http://localhost:3000/api/contractor/jobs/x/site-extras/y/claim-export${query}`, { method: "POST", headers: { origin } });
const body = { version: "extra-claim-export.v1", sha256: "a".repeat(64), record: { extraId: id(2) } };
beforeEach(() => { vi.clearAllMocks(); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); state.session = id(9); state.context.mockResolvedValue("stamped-context"); state.exportClaim.mockResolvedValue(body); });
afterEach(() => vi.unstubAllEnvs());

it("returns the export as a no-store JSON attachment named after the extra, from the session cookie and the path", async () => {
 const response = await POST(get(`?clientContractId=${id(3)}`), route);
 expect(response.status).toBe(200);
 expect(response.headers.get("cache-control")).toBe("no-store");
 expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
 expect(response.headers.get("content-disposition")).toBe(`attachment; filename="claim-${id(2)}.json"`);
 expect(JSON.parse(await response.text())).toEqual(body);
 expect(state.exportClaim).toHaveBeenCalledWith("stamped-context", id(9), id(1), id(2), { clientContractId: id(3) });
 expect(state.context).toHaveBeenCalledWith("pool", id(9));
});

it("refuses a cross-site request before reading the session or exporting", async () => {
 const response = await POST(get("", "https://attacker.example"), route);
 expect(response.status).toBe(403); expect(await response.json()).toEqual({ version: "extra-commercial-read-error.v1", code: "ORIGIN_FORBIDDEN" });
 expect(state.context).not.toHaveBeenCalled(); expect(state.exportClaim).not.toHaveBeenCalled();
});

it("refuses with the claim-record read's answers and never exports without a session or with extra query keys", async () => {
 state.exportClaim.mockRejectedValueOnce(new ExtraCommercialReadError("NOT_FOUND"));
 expect((await POST(get(), route)).status).toBe(404);
 state.exportClaim.mockRejectedValueOnce(new ExtraCommercialReadError("PERMISSION_DENIED"));
 expect((await POST(get(), route)).status).toBe(403);
 state.exportClaim.mockClear();
 expect((await POST(get("?residentEmail=x"), route)).status).toBe(400);
 state.session = undefined;
 const unauth = await POST(get(), route);
 expect(unauth.status).toBe(401); expect(await unauth.json()).toEqual({ version: "extra-commercial-read-error.v1", code: "UNAUTHENTICATED" });
 expect(state.exportClaim).not.toHaveBeenCalled();
});
