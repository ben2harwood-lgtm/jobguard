import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { workspace, suggestDays, view, acceptanceView, failure, trusted } = vi.hoisted(() => ({
  workspace: vi.fn(), suggestDays: vi.fn(), view: vi.fn(), acceptanceView: vi.fn(), failure: vi.fn(), trusted: vi.fn(),
}));
vi.mock("../../../../../../lib/synthetic-server", () => ({ practiceFailure: failure }));
vi.mock("../../../../../../lib/workspace-server", () => ({ workspaceApplication: workspace }));
vi.mock("../../../../../contractor/origin", () => ({ isTrustedBrowserOrigin: trusted }));
import { POST } from "./route";

const jobId = "11111111-1111-4111-8111-111111111111", quoteRevisionId = "22222222-2222-4222-8222-222222222222";
const params = { params: Promise.resolve({ id: jobId }) };
const body = { version: "work-plan-suggest-days.v1", quoteRevisionId, expectedVersion: 3, startDate: "2027-01-05" };
const post = (value: unknown) => POST(new Request(`http://127.0.0.1/api/v2-backend/jobs/${jobId}/work-plan/suggest-days`,
  { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) }), params);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  trusted.mockReturnValue(true);
  failure.mockReturnValue(null);
  workspace.mockResolvedValue({ workPlan: { suggestDays, view }, quote: { acceptanceView } });
  suggestDays.mockResolvedValue({ suggested: 2, bankHolidaysChecked: false, bankHolidaysCheckedThrough: "2027-12-31" });
  view.mockResolvedValue({ state: "draft", tasks: [], unplanned: [], quoteRevisionId, version: 5,
    changes: { added: [], changed: [], removed: [] }, scopeItems: [], templateKey: "trades.v1", extrasNotPlanned: [] });
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("CW-23 suggest-days route", () => {
  it("saves the suggested days and answers with the updated plan", async () => {
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(suggestDays).toHaveBeenCalledWith(jobId, body);
    expect(await response.json()).toMatchObject({ suggested: 2, bankHolidaysChecked: false, bankHolidaysCheckedThrough: "2027-12-31", plan: { planMade: true, version: 5, quoteRevisionId } });
  });

  it("refuses an untrusted origin, a bad body, and anywhere outside the local V2 app, without saving", async () => {
    trusted.mockReturnValueOnce(false);
    expect((await post(body)).status).toBe(403);
    expect((await post({ ...body, startDate: "5 Jan" })).status).toBe(400);
    expect((await post({ ...body, extra: true })).status).toBe(400);
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    expect((await post(body)).status).toBe(404);
    expect(suggestDays).not.toHaveBeenCalled();
  });

  it("answers a plan that moved on with the version conflict", async () => {
    const { WorkPlanError } = await import("@jobguard/db");
    suggestDays.mockRejectedValueOnce(new WorkPlanError("WORK_PLAN_VERSION_CONFLICT"));
    const response = await post(body);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "WORK_PLAN_VERSION_CONFLICT" });
  });
});
