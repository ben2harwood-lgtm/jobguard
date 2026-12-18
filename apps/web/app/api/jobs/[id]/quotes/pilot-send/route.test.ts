import { afterEach, expect, it, vi } from "vitest";
const built = vi.hoisted(() => ({ count: 0 }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("@jobguard/api/workspace", () => ({
  PilotQuoteSendApplication: class { constructor() { built.count += 1; } },
  pilotQuoteSendFailure: () => ({ status: 503, code: "PILOT_SEND_FAILED" }),
}));
vi.mock("../../../../../lib/identity-server", () => ({ identityApplication: () => ({ allowedOrigin: "https://pilot.example.test", provider: { digest: (v: string) => v } }) }));
vi.mock("../../../../../lib/linked-practice-entry", () => ({ enforcePracticePair: async () => undefined }));
vi.mock("../../../../../lib/synthetic-server", () => ({ syntheticPool: () => ({}) }));
const { GET, POST, DELETE } = await import("./route");
afterEach(() => { vi.unstubAllEnvs(); built.count = 0; });
const params = { params: Promise.resolve({ id: "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d" }) };
const request = (method: string) => new Request("https://pilot.example.test/api/jobs/x/quotes/pilot-send", { method, headers: { origin: "https://pilot.example.test", "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });

it("CW-47: the pilot send route is closed in rehearsal, production and anything else, before any work", async () => {
  for (const [local, env] of [["1", "synthetic_demo"], ["1", "production"], [undefined, "pilot_no_charge"], ["1", undefined]] as const) {
    vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
    for (const response of [await GET(request("GET"), params), await POST(request("POST"), params), await DELETE(request("DELETE"), params)]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "PILOT_SEND_UNAVAILABLE" });
    }
  }
  expect(built.count).toBe(0);
});

it("CW-47: a send or withdraw from another site is refused", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const foreign = new Request("https://pilot.example.test/api/jobs/x/quotes/pilot-send", { method: "POST", headers: { origin: "https://evil.example.test" }, body: "{}" });
  expect((await POST(foreign, params)).status).not.toBe(200);
  expect(built.count).toBe(0);
});
