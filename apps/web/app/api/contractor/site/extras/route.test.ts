import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteVisitError, siteVisitErrorCodes, siteVisitHttpStatus } from "@jobguard/core";
const { myExtras, workspace } = vi.hoisted(() => { const myExtras = vi.fn(); return { myExtras, workspace: vi.fn<() => Promise<{ siteExtras: { myExtras: () => Promise<unknown> } }>>(async () => ({ siteExtras: { myExtras } })) }; });
vi.mock("server-only", () => ({}));
vi.mock("../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
import { GET } from "./route";
const result = () => ({ version: "site-my-extras.v1", environment: "synthetic_demo", realExternalActions: 0, canRecordProceed: false, extras: [], truncated: false });
beforeEach(() => { vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); myExtras.mockReset(); workspace.mockClear(); myExtras.mockResolvedValue(result()); });
afterEach(() => vi.unstubAllEnvs());
describe("C4d thin Next adapter: my extras", () => {
 it("[C4d-W1] takes no input at all (a tenant, member or role in headers or query changes nothing) and answers 200 with no-store", async () => {
  const response = await GET(); expect(myExtras).toHaveBeenCalledExactlyOnceWith(); expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store"); expect(await response.json()).toEqual(result());
 });
 it.each(["pilot_no_charge", "production_billing", ""])("[C4d-W2] refuses mode %j before composition or the database", async mode => { vi.stubEnv("JOBGUARD_ENV", mode); const response = await GET(); expect(response.status).toBe(403); expect(await response.json()).toEqual({ version: "site-visit-error.v1", code: "MODE_FORBIDDEN" }); expect(workspace).not.toHaveBeenCalled(); expect(response.headers.get("cache-control")).toBe("no-store"); });
 it.each(siteVisitErrorCodes)("[C4d-W2] %s answers its one status with a code-only body and no-store", async code => { myExtras.mockRejectedValue(new SiteVisitError(code)); const response = await GET(); expect(response.status).toBe(siteVisitHttpStatus(code)); expect(await response.json()).toEqual({ version: "site-visit-error.v1", code }); expect(response.headers.get("cache-control")).toBe("no-store"); });
 it("[C4d-W2] removes unexpected PostgreSQL detail", async () => { myExtras.mockRejectedValue(new Error("PostgreSQL detail and a Fictional resident")); const response = await GET(); expect(response.status).toBe(503); expect(await response.json()).toEqual({ version: "site-visit-error.v1", code: "SITE_VISIT_UNAVAILABLE" }); });
});
