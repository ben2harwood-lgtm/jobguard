import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { session, read, failure } = vi.hoisted(() => ({ session: vi.fn(), read: vi.fn(), failure: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("../../../../../lib/synthetic-server", () => ({ hasSyntheticSession: session, practiceFailure: failure }));
vi.mock("../../../../../lib/workspace-server", () => ({ workspaceApplication: async () => ({ jobChanges: { read } }) }));
import { GET } from "./route";

const id = "11111111-1111-4111-8111-111111111111";
const get = (query = "") => GET(new Request(`https://fictional.invalid/api/v2-backend/jobs/${id}/changes${query}`),
  { params: Promise.resolve({ id }) });
beforeEach(() => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  session.mockReturnValue(true);
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("requires a V2 builder session and takes no approval, invoice or firm selector", async () => {
  for (const key of ["approvalId", "invoiceId", "tenantId"]) expect((await get(`?${key}=${id}`)).status).toBe(400);
  session.mockReturnValue(false);
  expect((await get()).status).toBe(401);
  vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
  expect((await get()).status).toBe(404);
  expect(read).not.toHaveBeenCalled();
});

it("passes through a held result with no cache or invented totals", async () => {
  const held = { version: "job-changes.v1", jobId: id, state: "held" };
  read.mockResolvedValue(held);
  const response = await get();
  expect(read).toHaveBeenCalledWith(id);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual(held);
});

it("keeps typed access refusals and hides unexpected database details", async () => {
  read.mockRejectedValue(new Error("sensitive query"));
  failure.mockReturnValueOnce(new Response(null, { status: 404 }));
  expect((await get()).status).toBe(404);
  const response = await get();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: "JOB_CHANGES_UNAVAILABLE" });
});

it("only sends summary fields on the opted-in read and keeps the same session gate", async () => {
  const summary = () => GET(new Request(`https://fictional.invalid/api/v2-backend/jobs/${id}/changes`, {
    headers: { "X-Job-Changes-View": "summary" },
  }), { params: Promise.resolve({ id }) });
  const net = { currency: "GBP", pence: 38000 };
  const view = { version: "job-changes.v1", jobId: id, state: "awaiting_bill",
    acceptedQuote: { net, lines: [{ description: "Private line" }] }, latestBill: null, netChange: null,
    differences: [], payments: [], credits: [], stages: [] };
  read.mockResolvedValue(view);
  const response = await summary();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ version: "job-changes-summary.v1", jobId: id, state: "awaiting_bill",
    acceptedQuote: { net }, latestBill: null, netChange: null, differences: [] });
  expect(await (await get()).json()).toEqual(view);
  session.mockReturnValue(false);
  expect((await summary()).status).toBe(401);
  expect(read).toHaveBeenCalledTimes(2);
});
