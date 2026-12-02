import { afterEach, beforeEach, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ jar: new Map<string, string>(), session: vi.fn(), workspace: vi.fn(), activate: vi.fn(), trial: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (key: string) => f.jar.has(key) ? { value: f.jar.get(key)! } : undefined }) }));
vi.mock("../../../../../lib/synthetic-server", () => ({ hasSyntheticSession: f.session, practiceFailure: () => null }));
vi.mock("../../../../../lib/workspace-server", () => ({ workspaceApplication: f.workspace }));
vi.mock("../../../../../lib/trial-server", () => ({ trialReply: f.trial }));
import { POST } from "./route";
import { POST as v2Post } from "../../../../v2-backend/jobs/[id]/quotes/activation/route";

const jobId = "11111111-1111-4111-8111-111111111111";
const allowed = "https://v2.jobguard.invalid";
const context = { params: Promise.resolve({ id: jobId }) };
const request = (path: string, origin?: string) => new Request(`http://127.0.0.1:3400${path}`, {
  method: "POST", headers: origin ? { origin, "x-forwarded-host": "attacker.invalid" } : {},
  body: JSON.stringify({ version: "practice-switch-live.v1" }),
});
const urls = [["original", `/api/jobs/${jobId}/quotes/activation`, POST], ["v2-backend", `/api/v2-backend/jobs/${jobId}/quotes/activation`, v2Post]] as const;

beforeEach(() => {
  vi.clearAllMocks(); f.jar.clear(); f.jar.set("jg_session", jobId);
  vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", allowed); vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  f.session.mockReturnValue(true); f.workspace.mockResolvedValue({ quote: { activate: f.activate } }); f.activate.mockResolvedValue({ status: "live" });
});
afterEach(() => vi.unstubAllEnvs());

it.each(urls)("V2-PAIR-1: the %s URL refuses a practice switch-live from an unconfigured or missing origin before the workspace", async (_name, path, handler) => {
  for (const origin of [undefined, "null", "https://attacker.invalid"]) {
    const response = await handler(request(path, origin), context);
    expect(response.status).toBe(403); expect(await response.json()).toEqual({ code: "ORIGIN_FORBIDDEN" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(f.workspace).not.toHaveBeenCalled(); expect(f.activate).not.toHaveBeenCalled();
});

it.each(urls)("the %s URL switches a practice job live from a configured origin", async (_name, path, handler) => {
  const response = await handler(request(path, allowed), context);
  expect(response.status).toBe(200); expect(f.activate).toHaveBeenCalledWith(jobId, { version: "practice-switch-live.v1" });
});

it("off the local V2 stack the original URL keeps main's behaviour: no origin check is added", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "");
  const response = await POST(request(`/api/jobs/${jobId}/quotes/activation`), context);
  expect(response.status).toBe(200); expect(f.activate).toHaveBeenCalledTimes(1);
});
