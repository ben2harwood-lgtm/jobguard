import { afterEach, beforeEach, expect, it, vi } from "vitest";

// CW-46: main's bare lock-bound invoice issue never runs in the V2 pilot; it is refused before the application is asked.
const mocks = vi.hoisted(() => ({ issueInvoice: vi.fn(), lock: vi.fn(), get: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "fixture-session" }) }) }));
vi.mock("../../../../../lib/synthetic-server", () => ({ hasSyntheticSession: () => true, practiceFailure: () => null }));
vi.mock("../../../../../lib/workspace-server", () => ({ workspaceApplication: async () => ({ finalAccountLock: mocks }) }));
import { POST } from "./route";

const params = { params: Promise.resolve({ id: "10000000-0000-4000-8000-000000000002" }) };
const post = (body: unknown) => new Request("http://fixture.invalid/lock", { method: "POST", body: JSON.stringify(body) });
beforeEach(() => { vi.resetAllMocks(); mocks.issueInvoice.mockResolvedValue({ issued: true }); mocks.lock.mockResolvedValue({ locked: true }); });
afterEach(() => vi.unstubAllEnvs());

it("refuses main's bare invoice issue in the V2 pilot before the application is asked", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const response = await POST(post({ version: "lock-bound-invoice.issue.v1" }), params);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: "PILOT_INVOICE_NOT_YET" });
  expect(mocks.issueInvoice).not.toHaveBeenCalled();
  expect((await POST(post({ version: "final-account.lock.v1" }), params)).status).toBe(200);
  expect(mocks.lock).toHaveBeenCalledTimes(1);
});
it("leaves the rehearsal's issue path as it was", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  expect((await POST(post({ version: "lock-bound-invoice.issue.v1" }), params)).status).toBe(200);
  expect(mocks.issueInvoice).toHaveBeenCalledTimes(1);
});
